# murasa でのローカル構築

Docker Engine 29 と Compose v5、Git、OpenSSL、Python 3、Bash を使用します。イメージ取得とビルドにはネットワークを使います。稼働時の各サービスは単一の internal bridge に接続され、ホストへのポート公開もありません。CoreDNS は `sunaba.test` と配下の A 問い合わせを Traefik に解決し、OAuth 専用の 1 名も同じ宛先に解決します。その他は NXDOMAIN を返します。Traefik は file provider を使うため Docker ソケットをマウントする必要がありません。

## 起動順序

1. 証明書と秘密を生成し、イメージを用意します。PDS は公式配布の OCI 版 `0.4.600`、内部の `@atproto/pds` は `0.6.0` です。参照するイメージの digest とソースのコミットは `compose.yaml` と `scripts/build-images` に固定されています。Docker の一時領域に余裕が必要です。ビルドスクリプトはキャッシュと一時ディレクトリを `~/.cache/sunaba-build/` に作ります。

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

3. relay の管理登録とローカルラベラーのセットアップを行います。セットアップは同じ volume と env で再実行できます。署名した操作をローカル PDS に渡します。PDS はローカル PLC へ公開して DID キャッシュを更新します。PLC 文書とPDS の `app.bsky.labeler.service/self` を確認してから DID を `env/local.env` へ保存します。

   ```bash
   scripts/register-relay > artifacts/relay-registration.json
   scripts/setup-ozone
   scripts/compose --profile moderation up -d --wait
   ```

4. ローカル Ozone DID が確定した後に Ozone UI と social-app のイメージをビルドします。Ozone と social-app は同じ設定でビルドをやり直せます。social-app は fork の `docs/sunaba-build.md` に従って `sunaba-social-app:local` を用意します。Web listener は 8100 番です。

   ```bash
   scripts/build-images ozone
   scripts/compose --profile moderation --profile ozone-ui up -d --wait
   # fork の手順で sunaba-social-app:local をビルドした後
   scripts/compose --profile moderation --profile ozone-ui --profile social-app up -d --wait
   ```

   隔離内ブラウザから `https://app.sunaba.test`、Ozone UI の `https://mod.oauth-local.sunaba.network` を開きます。Ozone API と PLC に記録するサービス URL は `https://mod.sunaba.test` です。ブラウザの信頼ストアには `certs/ca.pem` を追加してください。Ozone の管理ユーザーは `moderator.pds.sunaba.test`、パスワードは `env/local.env` の `OZONE_ACCOUNT_PASSWORD` です。ホストブラウザへの公開は任意の別プロファイルへ分離する想定で、ここでの合格対象は隔離プロファイルです。

## 検証とログ

```bash
scripts/test-ingest
scripts/verify-api
scripts/verify-restart
scripts/verify-oauth
scripts/compose --profile moderation --profile ozone-ui ps
scripts/compose logs coredns
```

API 検証は一意な A/B を作成し、両者の Tap が `active` かつ AppView 初期プロフィールが読めるまで待ちます。それからフォロー、投稿、返信、いいねを行い、表示と通知を URI で照合します。Ozone のラベル付与、期限、取り消し、定義の取得と発行元の陰性対照も検査します。ラベルの陰性対照はローカル Ozone の検証用 DB 行を購読に流し、cursor がその行を越えた後で AppView の保存と読み取りを検査します。結果は `artifacts/` に保存します。

`scripts/verify-oauth` は OAuth metadata と PDS の pushed authorization request を確認します。Ozone UI で OAuth ログインとラベル付与を再現するには、上の `scripts/verify-api` が生成した試験投稿を使用します。Playwright は隔離ネットワークに接続し、ローカル CA を信頼してブラウザを起動します。

```bash
mkdir -p "$HOME/.cache/sunaba-build/docker-tmp"
TMPDIR="$HOME/.cache/sunaba-build/docker-tmp" docker build \
  -f images/ozone-browser.Dockerfile -t sunaba-ozone-browser:playwright-1.57.0 images
scripts/verify-api
scripts/verify-ozone-ui
```

ブラウザの要求先、認証済み XRPC、emitEvent の ID、AppView 上のラベルを `artifacts/ozone-ui.log` に保存します。

AppView は同一コミットの workspace 依存を `pnpm deploy` で同梱します。API は上流と同じ `BskyAppView.create()` と署名鍵を使い、受け付けるラベラー DID だけを絞ります。dataplane の JSON RPC でヘルスを確認し、Tap レコードと集計は同じ DB トランザクションで確定します。Tap ingest は `processAll()` を待ってから ack し、再送は CID と既存インデックスで処理します。購読 worker の進捗は `scripts/compose logs ingest labels` で確認できます。ラベルは同じ発行元・URI・CID・値の最新状態を保存し、seq とラベルを一緒にコミットします。

Ozone UI の starter pack 表示は公式 OG カードの画像を生成せず、ローカル social-app にリンクします。OAuth、ハンドル解決、PLC、アプリへのリンク、パスワード画面の初期 PDS URL にローカル設定を使います。

上流 UI に残る手動遷移を以下に示します。アカウントや投稿から渡された URL も明示的なクリックで遷移します。

| 項目 | 参照先とコード |
|---|---|
| ガイドライン | bsky.social。`components/shell/ConfigurationFlow.tsx:437`、`components/config/Labeler.tsx:232` |
| DID 履歴の外部ビューア | web.plc.directory。`components/repositories/DidHistory.tsx:28` |
| プロフィール外部リンク | go.bsky.app のリダイレクト。`components/common/profileLinks/ProfileLinks.tsx:44` |
| 翻訳リンク | translate.google.com。`lib/locale/helpers.ts:92` |

停止は `scripts/compose --profile moderation --profile ozone-ui --profile social-app down` で行います。名前付き volume は維持されます。試験データごと新しく作り直す場合は、保持が必要なデータをバックアップしてから、専用の空 volume から同じ手順を実行します。秘密、DB、CA 鍵、スクリーンショットや認証情報を含むログは公開リポジトリに置かないでください。
