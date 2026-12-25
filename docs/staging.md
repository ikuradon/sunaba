# staging

用途は staging 専用アカウントでの検証です。Compose project は `sunaba-staging`、配置先は `/opt/sunaba/sunaba-staging` です。PLC は専用の PostgreSQL コンテナ、volume、資格情報を使います。その他の DB・PDS 鍵・データも staging 専用です。

## 起動前の確認

オーナー同意に加え、配置先に対する書き込みの承認を得てからデプロイします。staging ホストで次を実行し、空きメモリとディスクを作業ログに記録します。

```bash
free -m
df -h / /opt/sunaba "$(docker info --format '{{.DockerRootDir}}')"
docker version --format '{{.Server.Version}} {{.Server.Os}}/{{.Server.Arch}}'
docker compose version
test -s /etc/ssl/certs/ca-certificates.crt
docker network inspect traefik_network --format '{{.Id}}'
test ! -e /opt/sunaba/sunaba-staging
test -z "$(docker ps -aq --filter label=com.docker.compose.project=sunaba-staging)"
test -z "$(docker volume ls -q --filter label=com.docker.compose.project=sunaba-staging)"
test -z "$(docker network ls -q --filter label=com.docker.compose.project=sunaba-staging)"
test -z "$(docker image ls -q 'sunaba-staging/*')"
```

Docker Engine と Compose は linux/amd64 の最新の安定版を使います。常駐 14 サービスの上限合計は 13.5 GiB、`ops` の一時コンテナを加えると 14.25 GiB です。上限は実測値の代わりに使わず、起動段階ごとに `free -m` と `docker stats --no-stream` で確認します。swap の空きがない、またはホストに余力がない場合は起動を保留します。UI ビルドは ビルド用ホストで順番に行います。social-app の Web ビルドには約 8 GB が必要です。

ロールバック後に照合できるよう、起動前に次を管理端末側の作業ログに保存します。同じコマンドで削除後も採取します。

```bash
docker ps -a --format '{{.ID}} {{.Names}} {{.Status}}' | sort
docker network ls --format '{{.ID}} {{.Name}}' | sort
docker volume ls --format '{{.Name}}' | sort
docker network inspect traefik_network --format '{{range .Containers}}{{println .Name}}{{end}}' | sort
```

## DNS と TLS

Cloudflare の DNS レコードはオーナーが設定します。いずれも DNS のみ（プロキシ OFF）です。

| 名前 | 種別 | 値 |
|---|---|---|
| `staging.sunaba.network` | CNAME | `host.example.com` |
| `*.staging.sunaba.network` | CNAME | `host.example.com` |
| `*.pds.staging.sunaba.network` | CNAME | `host.example.com` |

`pds`、`plc`、`relay`、`api`、`cdn`、`mod`、`app`、`embed` は staging 配下の名前です。起動前にそれらと `check.pds.staging.sunaba.network` が staging ホストに解決することを確認します。apex の staging.sunaba.network は social-app の公開 URL です。

共有 Traefik の Docker provider、`websecure`、`resolver`（Cloudflare DNS-01）、`traefik_network` を使用します。PDS 本体の `pds.staging.sunaba.network` とハンドル用の `*.pds.staging.sunaba.network` は、別のルーターで証明書を 1 枚ずつ要求します。両方の DNS-01 が同じ `_acme-challenge.pds.staging.sunaba.network` を使うため、初回は PDS 本体の証明書を確認してからワイルドカードのルーターを有効にします。ハンドルは HTTPS の `/.well-known/atproto-did` で検証します。DNS-01 は `_acme-challenge` の CNAME をたどり、一時 TXT を CNAME 先のゾーンに作成します。ポートのホスト公開はありません。DB、Tap、ingest、dataplane、bsync、labels、ops は staging の bridge だけに接続します。公開 relay ルーターはヘルス、firehose、Tap が使う `listRepos` を公開し、PDS 登録は bridge 内から管理 API を使います。

PDS の crawler、Tap の upstream、PLC 参照は staging に固定します。relay の公開 requestCrawl は本番と同じく専用ルーター（本文上限 1,024 バイト）で受け付け、上流の既定の上限と禁止ドメインで判定します（`docs/production.md` の「公開 requestCrawl」）。試験は `staging-open-crawl.mjs` で、2 台目の PDS（A5）を公開 requestCrawl で受け入れます。通常の DNS と公開 HTTPS を使う bridge には外向き通信経路があります。AppView と PDS の SSRF 保護を有効にし、公開 PDS は招待制にします。検証では staging 専用のアカウントと招待を使います。

relay はホストのシステム CA バンドルを読み取り専用で使い、PDS と PLC の公開証明書を検証します。

### PDS 証明書の更新

証明書の期限が近づくと、Traefik の既定の更新期間で更新が始まり、同じ TXT 名への更新が重なる可能性があります。更新期には次を実行し、2 つの SNI で公開 CA の検証が通ること、SAN が各ホストを含むこと、両方の有効期限が更新されたことを確認します。 [Traefik の自動更新仕様](https://doc.traefik.io/traefik/https/acme/#automatic-certificate-renewal)

```bash
(
  set -e -o pipefail
  for host in pds.staging.sunaba.network moderator.pds.staging.sunaba.network; do
    printf '%s\n' "$host"
    openssl s_client -connect "$host:443" -servername "$host" \
      -verify_hostname "$host" -verify_return_error </dev/null 2>/dev/null |
      openssl x509 -noout -dates -ext subjectAltName -sha256 -fingerprint
  done
)
```

TXT 不一致で更新できない場合は、staging の 2 ルーターに関する ACME エラーだけを確認して共有 Traefik の管理者に連絡します。ラベルを外した証明書も自動更新され得るため、ラベルの付け直しを繰り返しても、注文を直列にできません。 [Traefik の自動更新仕様](https://doc.traefik.io/traefik/https/acme/#automatic-certificate-renewal)

管理者が承認済みの発行経路で staging の自動注文と干渉しないことを確認し、DNS-01 で `pds.staging.sunaba.network` だけを注文します。発行の成功と、`_acme-challenge.pds.staging.sunaba.network` が参照する CNAME の先で、その注文の一時 TXT が削除されたことを確認します。その後に `*.pds.staging.sunaba.network` だけを別注文で発行します。管理者が承認済みの証明書配信経路で staging の 2 名に反映し、上のコマンドで両方の SAN・期限・指紋を確認します。同じ失敗が 2 回続いたら注文を止めます。共有 ACME ストアの手動編集や共有 Traefik の再起動が必要な場合は、別途管理者の手順と承認を得ます。 [DNS-01 の発行手順](https://go-acme.github.io/lego/obtain/dns01/index.html)

## デプロイ

1. ビルド用ホストでレビュー済みの revision を checkout します。コアは local と同じ digest の配布イメージおよび同じ固定ソースで作られた PLC・relay・AppView を使います。手元にない配布イメージは `scripts/staging-images` 記載の digest を `docker pull` し、手元にないベースイメージは `scripts/build-images core` で作ります。Tap は relay と同じ固定 Indigo リビジョンのビルドを使います。旧 staging Tap から更新する場合も既存 DB を保持します。AppView だけを構築する場合は `scripts/build-images appview` で API と取り込み・ops の両方を作ります。Compose は転送した staging 専用タグ `STAGING_APPVIEW_API_IMAGE` と `STAGING_APPVIEW_INGEST_IMAGE` を使います。`prepare` は linux/amd64 の順序付き `RootFS.Layers` の SHA-256 をタグと一緒に記録し、`verify` がロード後の値と照合します。照合に失敗した場合は起動を保留します。

   ```bash
   set -euo pipefail
   revision=$(git rev-parse HEAD)
   mkdir -p artifacts
   scripts/staging-images prepare core > artifacts/staging-core.env
   ssh admin@host.example.com 'install -d -m 0755 /opt/sunaba/sunaba-staging'
   git archive "$revision" | ssh admin@host.example.com 'tar -x -C /opt/sunaba/sunaba-staging'
   scp artifacts/staging-core.env admin@host.example.com:/opt/sunaba/sunaba-staging/env/
   scripts/staging-images save core | ssh admin@host.example.com docker image load
   ssh admin@host.example.com 'cd /opt/sunaba/sunaba-staging && scripts/staging-images verify core env/staging-core.env'
   ```

2. staging ホストで秘密を生成し、先に外向き接続の前提になる 3 サービスを立ち上げます。新規の場合は `init-staging` が 0600 の env を作成し、再実行時は既存の値を使用します。`config --quiet` を使い、秘密を含む展開済み構成の出力は作業ログに残さないでください。

   ```bash
   cd /opt/sunaba/sunaba-staging
   scripts/init-staging
   scripts/staging-compose config --quiet
   scripts/staging-compose up -d --wait staging-plc staging-relay
   curl -fsS https://plc.staging.sunaba.network/_health
   curl -fsS https://relay.staging.sunaba.network/xrpc/_health
   pds_only=$(mktemp -p . compose.staging-pds.XXXXXXXX.yaml)
   sed '/traefik\.http\.routers\.sunaba-staging-pds-handles\./d' compose.staging.yaml > "$pds_only"
   docker compose -p sunaba-staging -f "$pds_only" --env-file env/staging.env --env-file env/staging-core.env \
     up -d --wait --no-deps staging-pds
   curl -fsS https://pds.staging.sunaba.network/xrpc/_health
   scripts/staging-compose up -d --wait --no-deps staging-pds
   rm -- "$pds_only"
   # 登録前は 404 でもよい。TLS の検証は必須。
   curl -sS -o /dev/null https://moderator.pds.staging.sunaba.network/.well-known/atproto-did
   scripts/staging-compose run --rm -T --no-deps ops node -e 'fetch("https://plc.staging.sunaba.network/_health").then(r=>{if(!r.ok)process.exitCode=1})'
   scripts/staging-compose up -d --wait
   curl -fsS https://api.staging.sunaba.network/.well-known/did.json
   scripts/staging-compose run --rm -T --no-deps ops node register-relay.mjs
   scripts/staging-setup-ozone
   scripts/staging-compose --profile moderation up -d --wait
   curl -fsS https://mod.staging.sunaba.network/xrpc/_health
   scripts/verify-staging-api
   ```

   `moderation` プロファイルは Ozone の API に加えて `staging-ozone-daemon` を起動します。daemon は Ozone の署名鍵（`#atproto_labeler`）で AppView の `com.atproto.admin.updateSubjectStatus` を呼び、テイクダウンを AppView へ押し出します（`OZONE_APPVIEW_PUSH_EVENTS`）。押し出しは PDS には届けません（Ozone に PDS を設定していないため）。

   TLS 発行待ちの場合は、ホストとコンテナ内の両方で公開 CA とホスト名の検証が成功するまで再確認します。Ozone セットアップは moderator の DID 文書とラベラー record を staging に登録し、公開 DID を env に保存します。検証は relay/PDS の active、Tap、PLC 文書とハンドルの HTTPS 解決、AppView の投稿・フォロー・返信・いいね・通知、Ozone の付与・取り消し・別発行者の除外を確認します。試験アカウントと投稿は staging DB に残り、証拠 JSON は `artifacts/` に保存します。

3. 上で表示された**公開の** staging Ozone DID を ビルド用ホストに持っていき、同じ revision から UI を再ビルドしてから転送します。両ビルドは `scripts/audit-staging-ui.mjs` を実行し、配布する social-app の静的アセットとテンプレート、Ozone UI の Next.js バンドルで staging URL と DID の存在、本番／公式の接続先がないことを検査します。固定版に含まれるパッケージ名、翻訳の代替テキスト、Lexicon の説明文は文字列の文脈を限定して除外します。監査失敗時はイメージを転送しません。コアや UI を更新する際も、イメージと対応する env ファイルをセットで配布します。

   ```bash
   set -euo pipefail
   read -r -p 'Staging Ozone DID: ' staging_did
   scripts/build-images staging-ozone "$staging_did"
   scripts/build-images staging-social-app "$staging_did"
   scripts/staging-images prepare ui > artifacts/staging-ui.env
   scripts/staging-images save ui | ssh admin@host.example.com docker image load
   scp artifacts/staging-ui.env admin@host.example.com:/opt/sunaba/sunaba-staging/env/
   ssh admin@host.example.com 'cd /opt/sunaba/sunaba-staging && scripts/staging-images verify ui env/staging-ui.env'
   ssh admin@host.example.com 'cd /opt/sunaba/sunaba-staging && scripts/staging-compose --profile moderation --profile ozone-ui --profile social-app up -d --wait'
   ```

4. 公開 HTTPS の staging.sunaba.network と embed の `/_health`、mod の `/oauth-client.json` を確認します。既定では `cdn` は AppView の内蔵画像経路を使い、本番互換の縮小・保存形式は新 CDN で検証します。Web の画像契約を試す場合は、`CDN_TRUSTED_PROXY=traefik` を設定し、`scripts/staging-compose up -d --wait cdn` で並行起動し、staging では `cdn-route`、`cdn-compat-route`、`api-cdn-route` の順で有効化します。staging では `api-cdn` の `BSKY_CDN_URL` が staging のホストを指します。staging PDS にアップロードした画像を元に、`https://cdn.staging.sunaba.network/img/feed_thumbnail/plain/<did>/<cid>` で画像が取得できてから、`env/staging.env` の `STAGING_CDN_URL_PATTERN` を `https://cdn.staging.sunaba.network/img/%s/plain/%s/%s` に設定して `scripts/staging-compose up -d --wait staging-pds` を実行します。PLC DB のバックアップは `scripts/staging-compose exec -T plc-postgres pg_dump -U postgres -Fc plc` を別保管先に保存し、対応する PDS スナップショットと同一の保管世代で管理します。別 DB で復元して DID 文書と監査ログを確認します。

## 丸ごと消す

以下は staging のデータと鍵を破棄します。残す必要がある場合は先にバックアップします。ホスト上の作業では project 名・パス・イメージタグを確認してから実行します。

```bash
set -euo pipefail
cd /opt/sunaba/sunaba-staging
scripts/staging-compose --profile '*' down -v --remove-orphans
test -z "$(docker ps -aq --filter label=com.docker.compose.project=sunaba-staging)"
test -z "$(docker volume ls -q --filter label=com.docker.compose.project=sunaba-staging)"
test -z "$(docker network ls -q --filter label=com.docker.compose.project=sunaba-staging)"
docker image ls --format '{{.Repository}}:{{.Tag}}' 'sunaba-staging/*' |
  xargs -r docker image rm --no-prune
cd /opt/sunaba
rm -rf -- /opt/sunaba/sunaba-staging
```

起動前と同じ一覧で既存コンテナ、ネットワーク、volume と `traefik_network` のメンバーを照合し、既存サービスの管理者が指定するヘルスチェックを確認します。共有 Traefik の ACME ストアは共有サービスの管理対象です。DNS を廃止する場合は、上表の 3 レコードのみをオーナーに削除依頼します。


## 普段は停止する

使用時だけ起動し、検証が終わったらデータとイメージを保持したまま停止します。

```bash
cd /opt/sunaba/sunaba-staging
scripts/staging-compose --profile moderation --profile ozone-ui --profile social-app up -d --wait
scripts/staging-compose --profile '*' down
```

staging も本番と同じ membership、Tap、Jetstream 取り込みを使います。既定は Jetstream URL が空なので外部ストリームへ接続しません。A5 はまず、staging PLC で解決できる 2 台目の PDS と staging DID のテスト用 Jetstream を使って確認できます。2 台目の PDS は、未登録時に相手側、登録後にメンバー側として使います。URL は staging env の `SUNABA_JETSTREAM_URLS` に指定します。実在する公式側 DID の検証が必要なら、まず staging PLC の 404 に限り公式 PLC を GET する読み取り専用の解決経路を別途評価します。staging PDS のアカウント作成・更新先は専用 PLC を維持し、Tap と AppView の双方が同じ DID を解決することを確認します。

### A5 用の 2 台目の PDS

`compose.staging.a5.yaml` の `a5` profile は、2 台目 PDS、Jetstream の試験用アダプターを追加します。ゾーンや証明書を追加せず、`*.pds.staging.sunaba.network` の既存 TLS を使います。アダプターは2 台目 PDS の firehose と同 PDS のレコードから、絞り込み・zstd・カーソル付きの Jetstream フレームを生成します。フォロー解除などのケースを専用 PLC のまま再現でき、公式サービスとの通信は不要です。

`env/a5.env` を 0600 で用意します。`A5_PDS_JWT_SECRET`、`A5_PDS_ADMIN_PASSWORD`、`A5_PDS_ROTATION_KEY` はそれぞれ独立した 32-byte の乱数を 16 進表記にします。`SUNABA_JETSTREAM_URLS=wss://a5-jet.pds.staging.sunaba.network/subscribe`、`SUNABA_MEMBERSHIP_INTERVAL_SECONDS=15`、`SUNABA_RELATION_GRACE_SECONDS=25` を設定します。

```bash
cd /opt/sunaba/sunaba-staging
a5=(scripts/staging-compose -f compose.staging.a5.yaml --env-file env/a5.env --profile a5)
"${a5[@]}" --profile moderation --profile ozone-ui --profile social-app up -d --wait
"${a5[@]}" run --rm -T --no-deps ops node staging-a5.mjs
"${a5[@]}" --profile '*' down
```

テストは公開の PDS 2 台目の DID を照合してから外部アカウントの追跡を試します。初回のプロフィールと投稿 20 件、Jetstream での更新・削除、追跡が連鎖しないこと、主 relay への登録と解除によるロール移動を検証します。メンバーの引用・返信と相手の初回 20 件の引用が解決し、引用先から先の参照や追跡が増えないことも確認します。実行結果は stdout に JSON 行で出ます。profile と staging 専用 DB・PDS volume は次回の試験用に保持します。通常運用ではベース構成だけを使い、試験 profile は停止します。


フォロー外通知の試験は A5 の 2 台目 PDS が主 relay のメンバー外にある状態で実行します。`scripts/staging-compose -f compose.staging.a5.yaml --env-file env/a5.env --profile a5 --profile moderation run --rm -T --no-deps ops node staging-inbound.mjs` は通知と削除、追跡中の相手のいいね・フォロー、staging Ozone での付与と取り消し、SQLSTATE 54000 の後の取り込みを確認します。試験専用の PostgreSQL トリガーを作成するため、staging の ops でだけ実行します。A5 の試験が終わったらボリュームを保持して停止します。
