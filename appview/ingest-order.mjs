export async function lockDid(trx, did) {
  await trx.selectNoFrom(eb => eb.fn('pg_advisory_xact_lock', [
    eb.fn('hashtext', [eb.val(did)]),
  ]).as('lock')).execute()
}

// Tap and Jetstream can see different revisions of the same record during
// backfill. A DID lock also serializes deletes with account events.
export function orderedIngest(db, receive, source, scope = source === 'jetstream' ? 'counterpart' : undefined, database, observe) {
  return async (event, { ack }) => {
    const persist = async (trx, txn) => {
      await lockDid(trx, event.did)
      const tracking = await trx.selectFrom('sunaba_tracking').select('role')
        .where('did', '=', event.did).forShare().executeTakeFirst()
      if (!tracking || (scope && tracking.role !== scope)) return
      const key = event.type === 'record'
        ? [event.did, event.collection, event.rkey].join('/') : event.did
      const rev = /^[234567abcdefghijklmnopqrstuvwxyz]{13}$/.test(event.rev) ? event.rev : null
      const time_us = event.time_us ?? null
      const previous = await trx.selectFrom('sunaba_event_version').selectAll()
        .where('key', '=', key).executeTakeFirst()
      if (rev && previous?.rev && rev < previous.rev) return
      if (time_us && previous?.time_us && time_us <= Number(previous.time_us)) return
      const account = (database || observe) && event.type === 'identity' && event.status !== undefined
      if (account && !event.isActive) {
        // Tap members are also reference targets. Establish the guard before a potentially non-atomic upstream unindex.
        // Keep it even if the event must be replayed.
        await db.insertInto('sunaba_counterpart_blocked').values({ did: event.did })
          .onConflict(c => c.column('did').doNothing()).execute()
      }
      await receive(event, { ack: async () => {}, txn })
      if (observe) await observe(trx, event)
      if (account && !event.isActive) {
        await trx.updateTable('sunaba_counterpart_snapshot').set({ attempts: 0, retry_at: null })
          .where('did', '=', event.did).execute()
      }
      if (account && event.isActive) {
        const blocked = await trx.deleteFrom('sunaba_counterpart_blocked')
          .where('did', '=', event.did).returning('did').executeTakeFirst()
        let invalidated = trx.deleteFrom('sunaba_counterpart_snapshot').where('did', '=', event.did)
        if (!blocked) {
          invalidated = invalidated.where('posts_done', '=', false).where('attempts', '=', 0).where('retry_at', 'is', null)
        }
        // A repo may have been unavailable before we ever saw its first account event.
        await invalidated.execute()
      }
      if (rev || time_us) {
        const values = { key, rev: rev ?? previous?.rev ?? null, time_us: time_us ?? previous?.time_us ?? null }
        await trx.insertInto('sunaba_event_version').values(values)
          .onConflict(c => c.column('key').doUpdateSet(values)).execute()
      }
      return tracking.role
    }
    const role = database
      ? await database.transaction(txn => persist(txn.db, txn))
      : await db.transaction().execute(trx => persist(trx))
    await ack()
    return role
  }
}
