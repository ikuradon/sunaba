# local・staging・本番の構成

staging の運用は [staging](staging.md)、本番の配置・切替・復旧手順は [本番 sunaba-prod](production.md) を参照してください。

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

| 設定 | local | staging | 本番 sunaba.io |
|---|---|---|---|
| `PDS_BSKY_APP_VIEW_URL` | `https://api.sunaba.test` | `https://api.staging.sunaba.network` | `https://api.bsky.app` |
| `PDS_BSKY_APP_VIEW_DID` | `did:web:api.sunaba.test` | `did:web:api.staging.sunaba.network` | `did:web:api.bsky.app` |
| `PDS_BSKY_APP_VIEW_CDN_URL_PATTERN` | `https://cdn.sunaba.test/img/%s/plain/%s/%s` | `https://cdn.staging.sunaba.network/img/%s/plain/%s/%s`（CDN の検証後に設定） | 現行の公式 AppView 向け設定を維持。未設定の場合は未設定を維持 |
| `PDS_MOD_SERVICE_URL` / `PDS_REPORT_SERVICE_URL` | `https://mod.sunaba.test` | `https://mod.staging.sunaba.network` | `https://mod.sunaba.network` |
| `PDS_MOD_SERVICE_DID` / `PDS_REPORT_SERVICE_DID` | セットアップで作成したローカル Ozone の DID | staging 専用 Ozone の DID | `did:plc:hjhlwomi2kwyrss5w5i5l7xq` |
| `PDS_CRAWLERS` | `https://relay.sunaba.test` | `https://relay.staging.sunaba.network` | `https://bsky.network,https://relay.sunaba.network` |
| `PDS_DID_PLC_URL` | `https://plc.sunaba.test` | `https://plc.staging.sunaba.network` | `https://plc.directory` |

本番の既定 AppView には公式を使い、モデレーションと通報は sunaba Ozone に送る構成です。staging は専用の認証情報、データ、PLC を使います。

### staging 専用 PLC の準備

1. `plc.staging.sunaba.network` を staging の Traefik に向け、ACME 証明書を発行します。固定版 PLC イメージに staging 専用 Postgres DB と資格情報を渡し、初回マイグレーション後に `/_health` を確認します。PDS と認証・解決クライアントの PLC URL を上表の staging 値へ切り替えてから、staging 専用アカウントを作成します。
2. PLC 専用 DB を定期的に別保管先へダンプし、PDS のスナップショットと同じ保管世代に紐付けます。別 DB へ復元し、代表の DID 文書と監査ログが一致することを確認します。staging の PDS と初期セットアップは上表の PLC URL を使います。social-app の staging ビルドには `EXPO_PUBLIC_PLC_URL=https://plc.staging.sunaba.network` を渡します。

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
| 公式側の相手の取り込み | Tap は sunaba relay と対象 PDS から取得。相手の live は公式 Jetstream を wantedDids で購読。 |
| spaces migration | 公式 PLC の既存アカウントに対する移行と PDS 更新の整合、失敗時の再試行 |
| Ozone | `did:plc:hjhlwomi2kwyrss5w5i5l7xq`、既存の秘密鍵と 2024 年の Ozone DB を引き継ぐ。別環境にコピーしたバックアップでマイグレーションをリハーサル。 |
| Cloudflare / S3 | CDN のフロント設定、S3 の権限・参照整合、キャッシュや blob 回収、移行期間中の書き込み先 |
