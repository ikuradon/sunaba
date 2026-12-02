# staging・本番への移行案

この構成と API 検証の適用範囲はローカルです。以下は切替計画です。

## 1. ローカルから staging への差分

| 項目 | local | staging |
|---|---|---|
| PDS とハンドル | `pds.sunaba.test` と `*.pds.sunaba.test` | `pds.staging.sunaba.network` と `*.pds.staging.sunaba.network` |
| 各サービス | `app/relay/api/cdn/embed/mod/plc.sunaba.test` | `app/relay/api/cdn/embed/mod/plc.staging.sunaba.network`、DID 文書の service endpoint と PDS/Ozone 設定も同時変更 |
| ACME・名前解決 | ローカル CA、CoreDNS、Traefik file provider | DNS を管理ドメインで設定し、Traefik で ACME を有効化 |
| PLC | 自前のローカル PLC | staging 専用の自前 PLC を `plc.staging.sunaba.network` に置く。専用 Postgres と専用のバックアップを使用 |
| サブネットと外向き制御 | 11.250.0.0/24 の単一 internal bridge | 公開風サブネットを廃止し、専用ネットワーク・送信先制御を環境に合わせて設計 |
| イメージ | 固定 SHA/digest、ローカル Ozone DID と URL をビルドに注入 | 同じソース固定方式で環境ごとに再ビルドし、staging DID と URL を使用 |
| PostgreSQL・PDS | ローカル volume と試験データ | staging 専用の別 DB、別鍵、別 CA/証明書 |

### PDS の接続先

| 設定 | local | staging 案 | 本番 sunaba.io |
|---|---|---|---|
| `PDS_BSKY_APP_VIEW_URL` | `https://api.sunaba.test` | `https://api.staging.sunaba.network` | `https://api.bsky.app` |
| `PDS_BSKY_APP_VIEW_DID` | `did:web:api.sunaba.test` | `did:web:api.staging.sunaba.network` | `did:web:api.bsky.app` |
| `PDS_BSKY_APP_VIEW_CDN_URL_PATTERN` | `https://cdn.sunaba.test/img/%s/plain/%s/%s` | `https://cdn.staging.sunaba.network/img/%s/plain/%s/%s`（CDN の検証後に設定） | 現行の公式 AppView 向け設定を維持。未設定の場合は未設定を維持 |
| `PDS_MOD_SERVICE_URL` / `PDS_REPORT_SERVICE_URL` | `https://mod.sunaba.test` | `https://mod.staging.sunaba.network` | `https://mod.sunaba.network` |
| `PDS_MOD_SERVICE_DID` / `PDS_REPORT_SERVICE_DID` | セットアップで作成したローカル Ozone の DID | staging 専用 Ozone の DID | `did:plc:hjhlwomi2kwyrss5w5i5l7xq` |
| `PDS_CRAWLERS` | `https://relay.sunaba.test` | `https://relay.staging.sunaba.network` | `https://bsky.network,https://relay.sunaba.network` |
| `PDS_DID_PLC_URL` | `https://plc.sunaba.test` | `https://plc.staging.sunaba.network` | `https://plc.directory` |

本番の既定 AppView には公式を使い、モデレーションと通報は sunaba Ozone に送る構成です。staging は専用の認証情報・データで検証し、接続先を確定してから環境別の設定を作成します。

### staging 専用 PLC の準備

1. `plc.staging.sunaba.network` を staging の Traefik に向け、ACME 証明書を発行します。固定版 PLC イメージに staging 専用 Postgres DB と資格情報を渡し、初回マイグレーション後に `/_health` を確認します。PDS と認証・解決クライアントの PLC URL を上表の staging 値へ切り替えてから、staging 専用アカウントを作成します。
2. PLC 専用 DB を定期的に別保管先へダンプし、PDS のスナップショットと同じ保管世代に紐付けます。別 DB へ復元し、代表の DID 文書と監査ログが一致することを確認します。コマンドは §3 の `example_plc` の例を使います。staging の PDS と初期セットアップは上表の PLC URL を使います。social-app の staging ビルドには `EXPO_PUBLIC_PLC_URL=https://plc.staging.sunaba.network` を渡します。

### ローカル専用の例外

上流ソースの行番号は固定済みリビジョンに対するものです。以下の例外は隔離構成に限ります。staging 移行時に例外を解除して再検証します。staging・本番の設定例では AppView の例外を明示的に無効にします。

```dotenv
BSKY_DISABLE_SSRF_PROTECTION=false
```

| 例外 | 挙動と上流根拠 |
|---|---|
| `PDS_DISABLE_SSRF_PROTECTION=true` | Identity/OAuth 等に渡す safeFetch の SSRF 制限と、DID 文書から導出した転送先で使う proxy の制限を緩める。ローカルの .test が DNS の前に拒否されるため必要。atproto `packages/pds/src/context.ts:253–293, 583–606`、`packages/pds/src/pipethrough.ts:47–68`。 |
| `BSKY_DISABLE_SSRF_PROTECTION=true` | ローカルでは AppView、dataplane、ingest の ID 解決を通常の fetch に切り替える。AppView の federated fetch も同様。dataplane と ingest は `true` のときだけ例外を有効にし、既定では `safeFetchWrap` を使用する。atproto `packages/bsky/src/index.ts:94–99, 277–293`、`packages/internal/fetch-node/src/unicast.ts:156–169`。 |
| `OZONE_DEV_MODE=true` | API と daemon の IdResolver が通常の fetch を使用。`packages/ozone/src/context.ts:143–147`、`daemon/context.ts:61–65`。 |
| 同上 | PDS クライアント作成時の HTTPS 必須チェックが緩み、safePdsFetch が通常の fetch に変わる。レコード取得とモデレーションのビュー・アクションがこの経路を使用。`packages/ozone/src/mod-service/util.ts:73–94`、`mod-service/views.ts:397–406`、`mod-service/index.ts:1674–1680`。 |
| 同上 | ユーザー設定取得の PDS クライアントと、blob diversion が有効な場合の blob 取得が通常の fetch に変わる。blob diversion はローカルで無効。`packages/ozone/src/api/moderation/getAccountPreferences.ts:7–26`、`daemon/blob-diverter.ts:26–40`。 |
| Ozone UI の OAuth 専用ホスト `mod.oauth-local.sunaba.network` | PDS OAuth は discoverable client ID と HTTPS callback の `.test` TLD を拒否する。隔離内の CoreDNS、CA の SAN、Traefik に 1 名だけ追加する。通常の公開 DNS は変えず、Ozone API と PLC のサービス URL は `mod.sunaba.test`。staging・本番では実際の Ozone ドメインを OAuth に使うため不要。atproto `packages/oauth/oauth-provider/src/client/client-utils.ts:17–28`、`client-manager.ts:564–568`。 |
| 公開風サブネット、ローカル CA、試験用 CoreDNS | relay・Tap の public-only transport を変更せずにローカル DNS/TLS を使うための試験構成。本番では通常のドメインと公開証明書を使う。 |

## 2. ローカルで検証できない本番固有部

| 項目 | staging・切替前に確認する点 |
|---|---|
| 公式 PLC | 実アカウントの DID、ハンドル、PDS endpoint、rotation key の整合と、既存 DID の継続性 |
| PDS のハイブリッド運用 | 本番 `sunaba.io` の既定 AppView は公式のまま。 `PDS_CRAWLERS` は `https://bsky.network,https://relay.sunaba.network`。既存経路と新 relay の双方を監視する。 |
| 公式側の相手の取り込み | sunaba relay だけを upstream にすると、対象 DID の backfill 後に公式側の人の live が届かない。Tap の upstream を公式 relay にするか、Tap を 2 系統にするかは staging で負荷・重複・同期遅延を比較して決定。 |
| spaces migration | 公式 PLC の既存アカウントに対する移行と PDS 更新の整合、失敗時の再試行 |
| Ozone | `did:plc:hjhlwomi2kwyrss5w5i5l7xq`、既存の秘密鍵と 2024 年の Ozone DB を引き継ぐ。別環境にコピーしたバックアップでマイグレーションをリハーサル。 |
| Cloudflare / S3 | CDN のフロント設定、S3 の権限・参照整合、キャッシュや blob 回収、移行期間中の書き込み先 |

## 3. 本番切替の順番と判断基準

以下のコマンドはレビュー用の雛形です。ホスト名、パス、DB 名、サービス名はダミーです。実行前に環境の構成と保管先に合わせ、メンテナンス時間・判断閾値・ロールバック担当を決めます。

1. **現行状態を保存し、復元を練習する。** DNS の A/AAAA/CNAME と TTL、PDS の上記環境変数、Traefik の経路、全イメージの digest、PLC / Ozone の公開文書を記録します。書き込み・マイグレーションを止めたチェックポイントで PDS データ一式（アカウント、シーケンサー、各 actor repo、鍵や blob への参照を含む）と Postgres を別保管先へバックアップします。S3 の blob はバケットのバージョンまたはスナップショットを記録します。

   ```bash
   set -e
   umask 077
   backup=/backup/example-release
   mkdir -p "$backup"
   docker compose --env-file ./example-current.env images --format json > "$backup/images.json"
   dig +noall +answer api.example.invalid A
   # ルーティング、env、DB から独立した Ozone 鍵の保管先は同じ版で保存する
   pds_data=/srv/example/pds
   sqlite3 -readonly "$pds_data/account.sqlite" ".backup '$backup/pds-account.sqlite'"
   sqlite3 "$backup/pds-account.sqlite" 'PRAGMA quick_check;'
   tar -C "$pds_data" -cpf "$backup/pds-data.tar" .
   for db in example_plc example_relay example_tap example_appview example_bsync example_ozone; do
     pg_dump --format=custom --dbname="service=$db" --file="$backup/$db.dump"
     pg_restore --list "$backup/$db.dump" > "$backup/$db.list"
   done
   ```

   本番 PDS が公式 PLC を使う場合は、PLC の dump は自前 DB が存在する環境でだけ行います。PDS のアーカイブと actor repo・blob を同期した状態で取得でき、別 DB への復元で代表 repo・Ozone の履歴を読めることが次へ進む条件です。Ozone の既存 DID と署名公開鍵も照合します。

2. **切替前の経路で新基盤を検証する。** relay、Tap、bsync、AppView、Ozone を起動し、relay の管理経路から対象 PDS を登録します。PDS は公式 AppView の既定値と両 crawler を維持し、MOD/REPORT の URL・DID を上表と照合します。

   ```bash
   docker compose --env-file ./example-next.env up -d --wait relay tap bsync dataplane api ozone
   curl -fsS --user admin --json '{"hostname":"pds.example.invalid"}' \
     https://relay.example.invalid/admin/pds/requestCrawl
   curl -fsS --user admin https://relay.example.invalid/admin/pds/list
   curl -fsS --get --data-urlencode 'actor=did:plc:aaaaaaaaaaaaaaaaaaaaaaaa' \
     https://api.example.invalid/xrpc/app.bsky.actor.getProfile
   ```

   relay が対象 PDS を購読中で、Tap の cursor と AppView の反映を継続して観測できたら次へ進みます。投稿・フォロー・返信・いいね・通知、Ozone OAuth、ラベル付与と解除、異なる発行者の除外を代表アカウントで確認します。いずれかが失敗したら公開切替を保留します。

3. **公開経路を段階切替する。** 管理対象の DNS と Traefik の変更を API、CDN、埋め込み、アプリの順で適用し、各段階で対象プロキシを読み替えます。PDS の移行が必要な場合は上表を確認した環境変数で PDS を再作成します。

   ```bash
   docker compose --env-file ./example-next.env up -d --wait --force-recreate traefik
   docker compose --env-file ./example-next.env up -d --wait --force-recreate pds
   curl -fsS https://api.example.invalid/xrpc/_health
   dig +noall +answer api.example.invalid A
   docker compose --env-file ./example-next.env logs --since 10m relay tap ingest labels
   ```

   例として、各段階で 10 分間、HTTP 5xx が 1% 未満、代表投稿の反映遅延が 30 秒以内、購読 cursor が継続して進むことを次段階の目安にします。サンプルが少なければ synthetic check を追加します。決めた閾値を超え続ける、既存アカウントの DID や公式 AppView への経路が崩れる、またはラベルの発行元・認証・データ整合性が変わる場合は切替を止め、復旧へ進みます。

## 4. 戻し方

1. **新しい書き込みを先に保全する。** 切替中に作られた repo、blob、Ozone 記録を退避し、復元後に残す書き込みと反映方法を確認します。公開済みの PLC 操作はバックアップファイルで巻き戻さず、公開 DID 文書・鍵の整合を確認します。
2. **経路と既存サービスを戻す。** 旧 Compose と digest、環境変数、Traefik 設定を復元して再作成し、管理経路で旧 DNS の宛先と TTL を戻します。PDS の `PDS_CRAWLERS`、公式 AppView と sunaba Ozone の URL/DID は切替前に記録した値で再作成します。新規 relay だけを停止する場合、対象 PDS の新規 relay 側での購読を止め、既存 relay の購読は維持します。

   ```bash
   docker compose -f ./example-saved.compose.yaml --env-file ./example-saved.env up -d --wait --force-recreate pds traefik
   # 新規 relay で登録した PDS だけを対象にする
   curl -fsS --user admin -X POST 'https://new-relay.example.invalid/admin/pds/block?host=pds.example.invalid'
   dig +noall +answer api.example.invalid A
   ```

3. **DB と鍵を切替前の組み合わせに戻す。** 新マイグレーションで互換性が失われた場合は既存 DB を保存したまま、別 DB にバックアップを復元します。Ozone DID を維持し、切替前の署名鍵と復元 DB のペアを旧サービスに設定します。PDS データも互換性に問題がある場合は、退避した書き込みの処理方針を確定した上で停止中に別 volume へアーカイブを復元してから切り替えます。

   ```bash
   createdb --maintenance-db='service=example_admin' example_ozone_restored
   pg_restore --exit-on-error --no-owner --dbname='service=example_ozone_restored' /backup/example-release/example_ozone.dump
   # example-saved.env に復元先 OZONE_DB_POSTGRES_URL と既存 Ozone 鍵を設定
   docker compose -f ./example-saved.compose.yaml --env-file ./example-saved.env up -d --wait --force-recreate ozone
   curl -fsS https://mod.example.invalid/.well-known/ozone-metadata.json
   ```

   旧環境の DID、公式 AppView の既定経路、crawler、relay/Tap の進捗、Ozone での付与・解除が正常で、退避した書き込みの照合も終えたら復旧完了とします。
