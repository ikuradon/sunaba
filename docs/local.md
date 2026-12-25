# ローカル構築

Docker Engine 29 と Compose v5、Git、OpenSSL、Python 3、Bash、`patch`、`tar`、`mktemp` などの基本コマンドを使用します。イメージ取得とビルドにはネットワークを使います。稼働時の各サービスは単一の internal bridge に接続され、ホストへのポート公開もありません。CoreDNS は `sunaba.test` と配下の A 問い合わせを Traefik に解決し、OAuth 専用の 1 名も同じ宛先に解決します。その他は NXDOMAIN を返します。Traefik は file provider を使うため Docker ソケットをマウントする必要がありません。

## 起動前の確認

固定サブネット `11.250.0.0/24` を使うため、1 ホストで同時に稼働できる sunaba は 1 組です。この範囲は実在する公開アドレス空間に含まれます。実行時は `internal: true` と `gateway_mode_ipv4: isolated` を維持し、データ作成前に隔離を検査します。

別 worktree で空ボリュームから再現する場合（T5 を含む）は、既存スタックを起動した worktree で、起動時と同じ project 名を指定して停止します。続いて、新しい worktree で未使用の project 名を選びます。

```bash
cd /path/to/existing-worktree
scripts/compose --profile '*' down  # 起動時に -p/COMPOSE_PROJECT_NAME を指定したらここでも同じ値を使用

cd /path/to/new-worktree
export COMPOSE_PROJECT_NAME=sunaba-t5-example
test -z "$(docker volume ls -q --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME")"
```

停止したスタックの名前付き volume は残ります。空ボリューム検証では新しい worktree と未使用の project 名を使い、既存 volume の削除は不要です。作業中は同じシェルで project 名を維持してください。

ローカル CA とシステム CA を結合する際、既定では Debian/Ubuntu 系の `/etc/ssl/certs/ca-certificates.crt` を読みます。ホストのパスが異なる場合は、読み取り可能な PEM バンドルを `SUNABA_SYSTEM_CA_FILE` に指定して `scripts/init-local` を実行します。サーバー証明書は、未作成または検証に失敗した場合に再発行されます。CA 自体の有効期限（365 日）が切れた場合は、既存の `certs/` を Git 管理外の安全な場所に退避し、`scripts/init-local` で CA を生成し直して関係コンテナを再作成し、隔離内ブラウザに新しい CA を登録します。

## 起動順序

1. 証明書と秘密を生成し、イメージを用意します。PDS は公式配布の OCI 版 `0.4.7001`、内部の `@atproto/pds` は `0.7.1` です。参照するイメージの digest とソースのコミットは `compose.yaml` と `scripts/build-images` に固定されています。Docker の一時領域に余裕が必要です。ローカルの `cdn`、imgproxy、blob 検証も内部ネットワークのみを使い、`cdn.sunaba.test/img/` と旧 `api.sunaba.test/img/` を配信します。アバターの縮小と保存形式は `python3 tests/test_cdn.py` で検証できます。ビルドスクリプト内では umask を `022` に固定します。キャッシュと一時ディレクトリは `~/.cache/sunaba-build/` に作ります。

   ```bash
   scripts/init-local
   scripts/build-images core
   scripts/compose pull traefik postgres pds tap bsync
   scripts/compose --profile moderation pull ozone
   docker pull busybox@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec
   ```

2. データ投入前に構成と稼働中コンテナの経路を検査します。fresh volume から起動した場合はこの時点で PDS のユーザーはゼロです。通常 bridge 上の一時 HTTP サーバーへの IP 直指定と、否定 DNS テストを別個に行います。

   ```bash
   scripts/compose up -d --wait
   scripts/verify-isolation > artifacts/isolation.log
   ```

3. relay の管理登録とローカルラベラーのセットアップを行います。セットアップは同じ volume と env で再実行できます。署名した操作をローカル PDS に渡します。PDS はローカル PLC へ公開して DID キャッシュを更新します。PLC 文書と PDS の `app.bsky.labeler.service/self` を確認してから DID を `env/local.env` へ保存します。

   ```bash
   scripts/register-relay > artifacts/relay-registration.json
   scripts/setup-ozone
   scripts/compose --profile moderation up -d --wait
   ```

   `moderation` プロファイルは Ozone の API に加えて `ozone-daemon` を起動します。daemon はテイクダウンを AppView の `com.atproto.admin.updateSubjectStatus` へ押し出します（`OZONE_APPVIEW_PUSH_EVENTS`）。

4. ローカル Ozone DID が確定した後に Ozone UI と social-app のイメージをビルドします。Ozone と social-app は同じ設定でビルドをやり直せます。`scripts/build-images social-app` は fork の固定コミットを取得し、`env/local.env` に保存された Ozone DID を含む公開ビルド引数で `sunaba-social-app:local` を作ります。Web listener は 8100 番です。social-app の Web バンドル生成には約 8 GB のメモリを使います。

   ```bash
   scripts/build-images ozone
   scripts/compose --profile moderation --profile ozone-ui up -d --wait
   scripts/build-images social-app
   scripts/compose --profile moderation --profile ozone-ui --profile social-app up -d --wait
   ```

   隔離内ブラウザから `https://app.sunaba.test`、Ozone UI の `https://mod.oauth-local.sunaba.network` を開きます。Ozone API と PLC に記録するサービス URL は `https://mod.sunaba.test` です。隔離内のブラウザの信頼ストアには `certs/ca.pem` を追加してください。Ozone の管理ユーザーは `moderator.pds.sunaba.test`、パスワードは `env/local.env` の `OZONE_ACCOUNT_PASSWORD` です。ホストブラウザへの公開用プロファイルは未提供です。

## AppView の依存とビルド

`scripts/build-images appview` は同じパッチ済みソースと frozen lock から `sunaba-appview:<SHA>-api`（HTTP API）と `sunaba-appview-ingest:<SHA>-worker`（dataplane・取り込み・ops）を作ります。片方だけを作る場合は `appview-api` または `appview-ingest` を指定します。`appview-cdn` は API ターゲットを CDN 用タグで出力します。

`images/appview.Dockerfile` は、固定 atproto ソースの `indexing.patch` 適用後に、上流の frozen lock とコード生成手順で runtime 用パッケージを作ります。Sunaba の private package は `appview/pnpm-lock.yaml` を frozen でインストールし、`@atproto/bsky` を含むローカル tarball の SHA-512 と registry 依存のバージョンを固定します。固定ソースやパッチを更新するときは、対象版を `scripts/build-images`、`appview/package.json`、`appview/pnpm-workspace.yaml` に揃えます。ビルドキャッシュ内の atproto リポジトリに固定 SHA がある状態で、リポジトリのルートから実行します。

```bash
set -euo pipefail
work=$(mktemp -d)
atproto=${SUNABA_BUILD_CACHE:-$HOME/.cache/sunaba-build}/atproto
revision=$(sed -n 's/^app_rev=//p' scripts/build-images)
node_image=$(sed -n 's/^FROM \(node@sha256:[a-f0-9]*\) AS node$/\1/p' images/appview.Dockerfile)
mkdir "$work/upstream" "$work/package"
git -C "$atproto" archive "$revision" | tar -xf - -C "$work/upstream"
patch --batch -d "$work/upstream" -p1 < appview/indexing.patch
cp appview/{package.json,pnpm-lock.yaml,pnpm-workspace.yaml} scripts/pack-atproto.mjs "$work/package/"
docker build --platform linux/amd64 --build-context "atproto=$work/upstream" \
  --target atproto-packages --output "type=local,dest=$work/package/vendor" \
  -f images/appview.Dockerfile "$work/package"
docker run --rm --platform linux/amd64 \
  -e COREPACK_HOME=/tmp/corepack -e XDG_CACHE_HOME=/tmp/cache \
  -v "$work/package:/work" -w /work "$node_image" \
  corepack pnpm install --lockfile-only --no-frozen-lockfile
diff -u -B appview/pnpm-lock.yaml "$work/package/pnpm-lock.yaml"
```

`diff -B` は pnpm が追加する空行だけの差を無視します。内容差があれば終了1になるので、固定ソースから生成した tarball の integrity と、変更を承認した依存だけが更新されていることを確かめます。同じ版の tarball を再生成した場合も、lock の `file:vendor/` の SHA-512 と実物を照合します。依存 manifest が同じでローカル tarball の integrity だけが古い場合は、そのファイルの SHA-512（Base64）を `openssl dgst -sha512 -binary <tarball> | openssl base64 -A` で再計算し、該当するローカル解決の `integrity` だけを更新します。依存 manifest が変わった場合は解決結果も照合します。

lock を `appview/pnpm-lock.yaml` に反映し、`python3 -m unittest discover -s tests -p test_appview_build.py` と通常の frozen ビルドで確認します。 `ERR_PNPM_IGNORED_BUILDS` が出た場合は、対象パッケージと版の install script をレビューして `allowBuilds` に個別の可否を記録します。tarball と作業用の `vendor/` は一時ディレクトリに置きます。作業後の削除には、コンテナが書いたファイルの所有者に応じて root 権限が必要な場合があります。

## 検証とログ

```bash
scripts/test-ingest
scripts/verify-api
scripts/verify-restart
scripts/verify-oauth
scripts/compose --profile moderation --profile ozone-ui --profile social-app ps
scripts/compose logs coredns
```

API 検証は一意な A/B を作成し、両者の Tap が `active` かつ AppView 初期プロフィールが読めるまで待ちます。それからフォローと投稿を行い、親投稿の取り込みを確認してから返信・いいねを送ります。表示と通知を URI で照合します。Ozone のラベル付与、期限、取り消し、定義の取得と発行元の陰性対照も検査します。ラベルの陰性対照はローカル Ozone の検証用 DB 行を購読に流し、cursor がその行を越えた後で AppView に保存されないことを検査します。API 側の絞り込みは、別発行者の試験行を AppView に直接入れ、dataplane で読める状態で API の明示的な要求から除外されることを確認します。試験行は検査後に削除します。結果は `artifacts/` に保存します。

`scripts/verify-oauth` は OAuth metadata と PDS の pushed authorization request を確認します。Ozone UI で OAuth ログインとラベル付与を再現するには、上の `scripts/verify-api` が生成した試験投稿を使用します。Playwright は隔離ネットワークに接続し、ローカル CA を信頼してブラウザを起動します。

```bash
mkdir -p "$HOME/.cache/sunaba-build/docker-tmp"
TMPDIR="$HOME/.cache/sunaba-build/docker-tmp" docker build \
  -f images/ozone-browser.Dockerfile -t sunaba-ozone-browser:playwright-1.57.0 images
scripts/verify-api
scripts/verify-ozone-ui
```

ブラウザの要求先、認証済み XRPC、emitEvent の ID、AppView 上のラベルを `artifacts/ozone-ui.log` に保存します。

social-app の UI テストは、上でビルドした Playwright イメージを使います。social-app 起動後に実行します。まず隔離を検査し、成人の生年月日を設定した試験用 A/B と保存済みラベラー購読を準備します。新規アカウントはオンボーディング完了と、途中でページを閉じて別ブラウザセッションから再ログインする経路を検証します。両経路のホームと PDS に保存されたフィードを検査します。

```bash
scripts/verify-social-ui
```

スクリーンショット、ブラウザリクエスト、DNS ログ、Playwright trace・HAR・storageState は実行ごとの `artifacts/t3.*` に保存します。認証情報が含まれるため、実行ディレクトリごと共有対象から外してください。`embed.sunaba.test` は同じ bskyweb に接続します。専用の埋め込み配信サービス（embedr）は fork の Web イメージに含まれていません。

C4 の監査は `scripts/build-images` の `social_rev` と同じコミットの fork で行います。ソースは `scripts/sunaba-audit.sh`、local Web 成果物は `--env local --ozone-did "$OZONE_DID" --bundle DIR` を付けて監査します。ビルドステージから監査対象を取り出す手順は fork の文書を参照してください。[fork のビルド・監査手順](https://github.com/ikuradon/sunaba-social-app/blob/390780a04afdabed3f913ab12afd9f4924ae676c/docs/sunaba-build.md#audit)

AppView の API と worker は同じ固定ソースから組み立てた tarball と frozen lock の依存を同梱します。API は上流と同じ `BskyAppView.create()` と署名鍵を使い、受け付けるラベラー DID だけを絞ります。dataplane の JSON RPC でヘルスを確認し、Tap レコードと集計は同じ DB トランザクションで確定します。Tap ingest は `processAll()` を待ってから ack し、再送は CID と既存インデックスで処理します。不正なレコードや status、DID が存在しないという確定応答は、イベント ID・DID・レコード URI・理由をログに残して ack します。Postgres のデータ例外（SQLSTATE 22）と行の必須項目・CHECK 違反（23502・23514）も同様です。did:web の通信失敗は 1 回の処理で最大 3 回まで再試行し、解決できなければログを残して ack します。DB 障害、PLC への通信障害、解釈できない例外は未 ack のまま再試行します。ingest の `/health` は起動後の本文パース拒否の累計と連続件数を返し、連続 20 件ごとに error ログを出します。有効なイベント ID を取得できないフレームも再試行扱いです。購読 worker の進捗は `scripts/compose logs ingest labels` で確認できます。ラベルは同じ発行元・URI・CID・値の最新状態を保存し、seq とラベルを一緒にコミットします。

Ozone UI の starter pack 表示は公式 OG カードの画像を生成せず、ローカル social-app にリンクします。OAuth、ハンドル解決、PLC、アプリへのリンク、パスワード画面の初期 PDS URL にローカル設定を使います。

上流 UI に残る手動遷移を以下に示します。アカウントや投稿から渡された URL も明示的なクリックで遷移します。

| 項目 | 参照先とコード |
|---|---|
| ガイドライン | bsky.social。`components/shell/ConfigurationFlow.tsx:437`、`components/config/Labeler.tsx:232` |
| DID 履歴の外部ビューア | web.plc.directory。`components/repositories/DidHistory.tsx:28` |
| プロフィール外部リンク | go.bsky.app のリダイレクト。`components/common/profileLinks/ProfileLinks.tsx:44` |
| 翻訳リンク | translate.google.com。`lib/locale/helpers.ts:92` |

停止は `scripts/compose --profile moderation --profile ozone-ui --profile social-app down` で行います。名前付き volume は維持されます。試験データごと新しく作り直す場合は、保持が必要なデータをバックアップしてから、専用の空 volume から同じ手順を実行します。秘密、DB、CA 鍵、スクリーンショットや認証情報を含むログは公開リポジトリに置かないでください。
