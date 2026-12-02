# staging・本番への移行案

この構成と API 検証の適用範囲はローカルです。以下は切替計画です。

## 1. ローカルから staging への差分

| 項目 | local | staging |
|---|---|---|
| PDS とハンドル | `pds.sunaba.test` と `*.pds.sunaba.test` | `pds.staging.sunaba.network` と `*.pds.staging.sunaba.network` |
| 各サービス | `app/relay/api/cdn/embed/mod/plc.sunaba.test` | `app/relay/api/cdn/embed/mod/plc.staging.sunaba.network`、DID 文書の service endpoint と PDS/Ozone 設定も同時変更 |
| ACME・名前解決 | ローカル CA、CoreDNS、Traefik file provider | DNS を管理ドメインで設定し、Traefik で ACME を有効化 |
| PLC | 自前のローカル PLC | 未決・推奨は staging 用の自前 PLC |
| サブネットと外向き制御 | 11.250.0.0/24 の単一 internal bridge | 公開風サブネットを廃止し、専用ネットワーク・送信先制御を環境に合わせて設計 |
| イメージ | 固定 SHA/digest、ローカル Ozone DID と URL をビルドに注入 | 同じソース固定方式で環境ごとに再ビルドし、staging DID と URL を使用 |
| PostgreSQL・PDS | ローカル volume と試験データ | staging 専用の別 DB、別鍵、別 CA/証明書 |

### ローカル専用の例外

上流ソースの行番号は固定済みリビジョンに対するものです。以下の例外は隔離構成に限ります。staging・本番の設定見本には含めず、staging 移行時に解除して再検証します。

| 例外 | 挙動と上流根拠 |
|---|---|
| `PDS_DISABLE_SSRF_PROTECTION=true` | Identity/OAuth 等に渡す safeFetch の SSRF 制限と、DID 文書から導出した転送先で使う proxy の制限を緩める。ローカルの .test が DNS の前に拒否されるため必要。atproto `packages/pds/src/context.ts:253–293, 583–606`、`packages/pds/src/pipethrough.ts:47–68`。 |
| `BSKY_DISABLE_SSRF_PROTECTION=true` | AppView のアカウント解決と federated fetch を通常の fetch に変える。dataplane と ingest にもローカル URL 用の fetch を明示。atproto `packages/bsky/src/index.ts:94–99, 277–293`、`packages/internal/fetch-node/src/unicast.ts:156–169`。 |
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

1. 現行の DNS TTL、コンテナ digest、設定、Traefik 経路、PLC 文書を記録します。PDS の SQLite・repo・blob、Postgres から一貫性のあるバックアップを取り、Ozone の秘密鍵と rotation key は既存の安全な保管場所で照合します。復元を staging で練習し、バックアップと復元時点の許容差を決めます。
2. 新環境の PLC 解決・DB 接続を確認し、relay、Tap、bsync、AppView を起動します。relay の公開ホストは `relay.sunaba.network` です。PDS を管理経路で登録し、relay の active、Tap cursor、プロフィール・投稿・フォロー・返信・いいね・通知を確認します。
3. Ozone を既存 DID・鍵・DB で起動します。既存 issuer とラベル定義の一致、OAuth ログイン、付与・解除、AppView と social-app が sunaba Ozone のみを用いることを確認します。PDS の既定 AppView は公式を維持し、両 crawler の設定と連続した同期を確認します。
4. API、CDN、埋め込み、social-app の順に経路を切り替え、HTTP/WS エラー、データの欠落、購読遅延を監視します。DID の解決や認証、ラベル、既存ハイブリッド経路のいずれかに不整合があれば次の切替を保留します。

## 4. 戻し方

1. 新環境への経路切替を止め、Traefik と DNS を記録済みの値へ戻します。PDS の公開鍵・PLC 文書と Ozone DID は切替前の状態と照合し、公開した PLC 操作をファイルの上書きで巻き戻さないようにします。
2. crawler、Ozone と AppView の設定を記録済みの構成へ戻します。新環境での書き込みがあれば、repo、blob、モデレーション記録を先に退避し、復元対象と継続利用する記録を決定します。
3. DB migration が互換性を壊している場合はスナップショットを別 DB に復元して整合性を検証し、旧コンテナから参照を切り替えます。relay の再接続、Tap/AppView cursor、PDS 既定の公式 AppView と両 crawler、Ozone でのラベル付与・解除を確認します。
