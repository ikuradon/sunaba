export async function lockDid(trx, did) {
  await trx.selectNoFrom(eb => eb.fn('pg_advisory_xact_lock', [
    eb.fn('hashtext', [eb.val(did)]),
  ]).as('lock')).execute()
}

// Tap and Jetstream can see different revisions of the same record during
// backfill. A DID lock also serializes deletes with account events.
export function orderedIngest(db, receive, source, scope = source === 'jetstream' ? 'counterpart' : undefined) {
  return async (event, { ack }) => {
    const role = await db.transaction().execute(async trx => {
      await lockDid(trx, event.did)
      const tracking = await trx.selectFrom('sunaba_tracking').select('role')
        .where('did', '=', event.did).executeTakeFirst()
      if (!tracking || (scope && tracking.role !== scope)) return
      const key = event.type === 'record'
        ? [event.did, event.collection, event.rkey].join('/') : event.did
      const rev = /^[234567abcdefghijklmnopqrstuvwxyz]{13}$/.test(event.rev) ? event.rev : null
      const time_us = event.time_us ?? null
      const previous = await trx.selectFrom('sunaba_event_version').selectAll()
        .where('key', '=', key).executeTakeFirst()
      if (rev && previous?.rev && rev < previous.rev) return
      if (time_us && previous?.time_us && time_us <= Number(previous.time_us)) return
      // Tap's backfill identity snapshot has no revision or timestamp.
      if (source === 'tap' && event.type === 'identity' && previous?.time_us &&
          tracking.role === 'counterpart') return
      await receive(event, { ack: async () => {} })
      if (rev || time_us) {
        const values = { key, rev: rev ?? previous?.rev ?? null, time_us: time_us ?? previous?.time_us ?? null }
        await trx.insertInto('sunaba_event_version').values(values)
          .onConflict(c => c.column('key').doUpdateSet(values)).execute()
      }
      return tracking.role
    })
    await ack()
    return role
  }
}
