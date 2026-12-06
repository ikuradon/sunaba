# 本番 sunaba-prod

Compose project `sunaba-prod` の構成と、誰の環境でも使える運用手順をまとめる。ホスト固有の値（ホスト名、配置先、IP）は含めず、例は `example.com` と `/opt/sunaba` のような一般名で書く。特定の本番環境での切替・移行・停止判定の記録と、その環境の実値を使う手順は、非公開の運用リポジトリにある。

## 構成と配置

配置先は `$SUNABA_DEPLOY_DIR`（既定 `/opt/sunaba/sunaba-prod`）。PostgreSQL の DB は `relay`、メンバー用の `tap`、`appview`、`bsync`、`ozone`。PDS の正本は `data/pds` と S3 互換のオブジェクトストレージ。relay の `/events` はバックアップ対象外で、PDS から再構築する。Jetstream のカーソル、メンバー、関係と猶予は `appview` DB に保存する。相手の初回取得状態も `appview` に保存する。

公開ルーターは `SUNABA_PUBLIC=false` が既定で、公開するときに `true` にする。共有の Traefik は `traefik_network` で接続し、同じ `sunaba.io` と `sunaba.network` のワイルドカード証明書を参照する。共有 Traefik の設定は編集しない。共有ネットワークの別名は `sunaba-prod-*` に限定し、汎用名の `api`、`pds`、`relay`、`ozone` は内部ネットワークのみに設定する。

### ホスト env ファイル

ホスト固有の値は、スクリプトが `${SUNABA_HOST_ENV:-/etc/sunaba/host.env}` から読む。`KEY=VALUE` の行だけを文字通り読み（`source` しない）、プロセスの環境に同名の値があればそちらを優先する。ファイルが無ければ下表の既定値を使う。root 所有の 0600 を推奨する。

| 変数 | 既定値 | 用途 |
|---|---|---|
| `SUNABA_COMPOSE_ROOT` | `/opt/sunaba` | Compose project を並べる親ディレクトリ |
| `SUNABA_DEPLOY_DIR` | `$SUNABA_COMPOSE_ROOT/sunaba-prod` | 本番 project の配置先 |
| `SUNABA_BACKUP_ROOT` | `/var/backups/sunaba` | バックアップ世代の保管先 |
| `SUNABA_BACKUP_HOST` | 空 | 空でなければ、バックアップ実行時にホスト名がこの値と一致することを確認する |
| `SUNABA_BACKUP_METRICS` | 空 | 空でなければ、バックアップの指標（textfile 形式）をこのパスに書く。空なら書かない |
| `SUNABA_TRAEFIK_LOG_DIR` | `/opt/sunaba/traefik/logs` | Traefik のアクセスログの置き場（アクセスログの集計が読む） |
| `SUNABA_CDN_CACHE_DIR` | `/opt/sunaba/cdn-cache` | 画像 CDN の専用キャッシュ領域のマウント先。Compose の `CDN_CACHE_DIR` はその配下の `data` を指定する |
| `SUNABA_CDN_IMAGE_DIR` | `/var/cache/sunaba-cdn` | キャッシュ用ループバックイメージの置き場 |

MinIO の DNS を補助 Compose の `extra_hosts` で上書きするときだけ使う `SUNABA_BLOB_HOST` と `SUNABA_BLOB_HOST_OVERRIDE` は、ホスト env ファイルではなく `env/production.env` に書く（`scripts/production-compose` がそこから読む）。`SUNABA_BLOB_BACKEND=r2` では使わない。

アプリの秘密（`POSTGRES_PASSWORD`、`PDS_JWT_SECRET`、`OZONE_SIGNING_KEY_HEX` など）は `env/production.env`（0600）に置く。初回に `scripts/init-production` が一度だけ作る。値を端末やログに出さず、Compose の `config` を確認するときは `--quiet` か、必要な判定だけを出力する。

## 初回の構築と更新

0. 前提: 秘密の移行元として、旧構成の 2 project の env が必要になる。`scripts/init-production` は `$SUNABA_COMPOSE_ROOT` 配下の `sunaba-io/env/pds`、`sunaba-network/env/bsky`、`sunaba-network/env/ozone` から PDS・AppView・Ozone の値（`PDS_JWT_SECRET`、`BSKY_SERVICE_SIGNING_KEY`、`OZONE_SIGNING_KEY_HEX` など）を読み、`$SUNABA_DEPLOY_DIR/env/production.env` に書き出す（PostgreSQL・relay・Tap・bsync の認証情報は新規に生成する）。旧 env を持たない新規の環境では、`env/production.env.example` を `env/production.env` にコピーして 0600 にし、空欄の値を自分で用意して埋める（`init-production` は不要）。秘密はコードとして実行せず、端末やログに出さない。
1. ビルド用ホストで承認済み revision のイメージを作る。配布前後で linux/amd64 の順序付き RootFS の SHA-256 を照合する。

   ```bash
   scripts/build-images appview
   scripts/build-images production-ozone
   scripts/build-images production-social-app
   scripts/production-images prepare core > production-core.env
   scripts/production-images prepare ui > production-ui.env
   scripts/production-images save core > sunaba-prod-core.tar
   scripts/production-images save ui > sunaba-prod-ui.tar
   ```

2. 本番ホストの配置先に同じ revision を展開し、両 env を `env/` に、tar を受け渡し先に置く。読み込みと照合、初期化、構成の検査を行う。

   ```bash
   cd /opt/sunaba/sunaba-prod
   docker image load -i sunaba-prod-core.tar
   docker image load -i sunaba-prod-ui.tar
   scripts/production-images verify core env/production-core.env
   scripts/production-images verify ui env/production-ui.env
   scripts/init-production
   scripts/production-compose config --quiet
   scripts/production-compose config --format json | jq -e '
     .name == "sunaba-prod" and
     all(.services[] | select(.labels["traefik.enable"] != null); .labels["traefik.enable"] == "false")'
   ```

3. 公開前の状態で内部サービスを起動する。共有ネットワークに追加された別名が `sunaba-prod-*` だけであることを、起動前後の一覧の差分で確認する。

   ```bash
   scripts/production-compose up -d --wait postgres sunaba-prod-relay tap-members bsync dataplane sunaba-prod-api ingest jetstream
   ```

4. 公開の準備が整ったら `env/production.env` の `SUNABA_PUBLIC=true` にして `scripts/production-compose up -d --wait` を実行し、`scripts/verify-production` で読み取り検査を行う。書き込みの確認は、専用の試験アカウントで `--write-test` を使う。

更新するときは、稼働中のイメージ ID と、現在の Compose・env を退避してから、変更するサービスだけを `up -d --no-deps --wait <サービス>` で再作成する。依存先として PDS・Web・Ozone を巻き込んで再作成しない。戻すときは退避したイメージとファイルを復元し、同じ順序で再作成する。AppView の worker（`dataplane`・`ingest`・`jetstream`・`labels`・`ops`）は `PRODUCTION_APPVIEW_INGEST_IMAGE`、API は `PRODUCTION_APPVIEW_IMAGE` でイメージを指定する。`ingest` が取り込み用テーブルを作るため、`ingest` の healthy を待ってから `jetstream` を更新する。

R2 などの S3 互換ストレージを使う場合は `SUNABA_BLOB_BACKEND=r2` を設定し、`env/r2.env`（0600）に `SUNABA_R2_BUCKET`、`SUNABA_R2_ENDPOINT`、`SUNABA_R2_ACCESS_KEY_ID`、`SUNABA_R2_SECRET_ACCESS_KEY` を置く（リージョンは `auto`）。`scripts/production-compose` は `r2.env` が無い、またはモードが 0600 でなければ起動しない。

PostgreSQL を再作成すると、Ozone API の `LISTEN label_channel` 専用接続が失われ、ヘルスが正常でも新規ラベルが配信されないことがある。DB が healthy に戻ったら `scripts/production-compose restart --no-deps sunaba-prod-ozone` で Ozone API だけを再起動し、「Ozone ラベル配信の監視」の `listen_connected` が `true` に戻ることと、試験ラベルの付与・反映・解除を確認する。

バックアップと復元は [バックアップと復元](backup.md) を参照。

## 取り込み範囲と relay の管理

登録先の根拠は内部 relay の `/admin/pds/list`。固定 Indigo の relay は登録時に既存の repo を列挙しないため、有効な登録 PDS にだけ HTTPS の `com.atproto.sync.listRepos` をページングして読み、DID 文書の HTTPS PDS endpoint とホストを照合する。非 active または blocked のホストは外す。既定 600 秒ごとに更新し、relay の `#account` と `#identity` は個々の DID を直ちに照合する。移動や削除が確定すればメンバーから外す。一覧取得の失敗、空になった一覧、既知の前回件数の半数未満しか返さない一覧では、前回の集合を維持して警告する。明示的な ban や、DID 文書で確認できた移行は反映する。

メンバーのフォロー、いいね、リッチテキストのメンションが追跡関係を作る。メンバーの DID と相手、元のレコード URI と理由を AppView DB に保存し、レコード変更と削除に追随する。相手側のレコードから対象は拡張しない。最後の関係が切れた相手は既定 7 日後に Jetstream フィルターから外す。別のメンバーとの関係があれば残る。既存 AppView データは残す。過去の会話・通知への参照を維持するためで、再購読までは更新されない。追跡外の公式側アカウントからの返信・メンションは通知に現れない。

管理操作は内部 relay のみに送る。登録、解除（ban）、再開の例を示す。

```bash
scripts/production-compose run --rm -T --no-deps ops node production-relay.mjs list
scripts/production-compose run --rm -T --no-deps ops node production-relay.mjs register pds.example.net
scripts/production-compose run --rm -T --no-deps ops node production-relay.mjs block pds.example.net
scripts/production-compose run --rm -T --no-deps ops node production-relay.mjs unblock pds.example.net
scripts/production-compose run --rm -T --no-deps ops node production-relay.mjs register pds.example.net
```

登録後は `tap-members` と `ingest` が登録 PDS のメンバーを全コレクションで取り込む。メンバーの登録解除と相手の関係は従来どおり AppView DB に反映する。メンバーの投稿やフォロー等から相手の追跡を開始する。相手のレコードから追跡範囲は広げない。定期更新を待たずにホスト一覧を再取得する場合は、`scripts/production-compose restart ingest` を実行する。

### 公開 requestCrawl（Bluesky 運営以外の PDS を受け入れる）

公開 relay は health、subscribeRepos、listRepos、listHosts と requestCrawl のみ。管理 API は公開しない。requestCrawl は専用ルーターで relay に送る。依頼 1 件ごとに relay が申告ホストへ `describeServer`（5 秒期限、公開 IP のみ）を取りに行くため、Traefik で送信元ごとに毎分 10 件（バースト 5）、全体で毎分 60 件（バースト 10）、同時実行 4 件に制限する（超過は 429、この順で判定）。全体と同時実行は Traefik が設定する固定の `X-Sunaba-Crawl-Key` で数えるため、Host の表記やクライアントのヘッダーでは分割できない。本文は buffering で 1,024 バイトに制限する（超過は relay に届く前に 413）。`describeServer` の応答サイズは上流の relay では制限できない（上流の既定のまま、残るリスク）。relay は上流の既定の判定をそのまま使う: HTTPS のみ（`RELAY_ALLOW_INSECURE_HOSTS` は未設定）、禁止ドメインは 401 `DomainBan`、`describeServer` に応答しないホスト（relay など）は 400 `HostNotFound`、新規ホストは 1 日 50 件まで（`RELAY_NEW_HOSTS_PER_DAY_LIMIT`）、新規ホストのアカウント上限は 100（`RELAY_DEFAULT_ACCOUNT_LIMIT`）。`RELAY_TRUSTED_DOMAINS` の `sunaba.io`（完全一致）だけは上限が実質無制限。

受け入れたホストのアカウントは、管理者の登録と同じく「sunaba の人」（メンバー）になり、Tap の取り込み、相手の追跡、通知の対象になる。ingest は relay の `RepoLimit` を新しいメンバー（別ホストからの移動を含む）の受け入れ上限として、どの経路でも同じ規則で使う。

- 定期走査: ホストの `listRepos` が `RepoLimit` を超えたら、そのホストから新しいメンバーを追加せず（既存メンバーは保持）、`Host repo list exceeds the relay account limit` を警告する。一覧が上限内でも、relay が throttled とした候補は追加しない。`RepoLimit` が無いホストからは追加しない。
- 外の PDS への問い合わせ（一覧・DID 解決・relay 照会）は、メンバー更新の共有キューの外で、ホストごとに独立して進める（同時 4 ホスト、1 ホスト内は同時 4 件、1 ホスト 60 秒、1 件 15 秒）。一覧は 1 ページ 2 MiB まで、各ページで新しい DID が増えることを条件とする。期限を過ぎたら待たずに先へ進み、遅れて届いた結果は使わない。打ち切った問い合わせも終わるまで同時実行の上限（8 件）に数える。上限に達したら、期限まで順番に空きを待つ。結果が揃っていないホストから先に走査する。DID 解決と relay 照会の結果は 30 分保持し（DID 解決のエラーは 2 分、relay 照会のエラーは次回の走査で取り直す）、未取得のものから順に進めるので、1 回で終わらないホストも次回に続きから進む（`Membership scan of host continues next time` を警告し、そのときは 30 秒後に走査し直す）。
- 一覧・解決・照会がすべて揃ったホストは、その時点の結果を固定して保存する。新しいメンバーはこの固定結果からだけ追加する。条件は、relay がそのアカウントを照会済みで、throttled でも deleted でもないこと。保存から 30 分（または 3 周期）を過ぎた結果は使わず、DID 解決と relay 照会もそれぞれ取得から同じ期間内であること。DID がどのホストにいるかは、すべてのホストの結果と最新の解決のうち、いちばん新しいもので決める（処理の順番によらない）。上限は、そのホストの既存メンバーと relay の通知で決まったメンバーを先に数え、残りの枠の分だけ新規・移動を追加する。移動先が満杯なら追加せず、旧ホストからは外れる。relay のアカウント単位の通知でその DID の所属が決まった後は、それより前に始めた走査の結果でその決定を覆さない。
- 反映の判断（`applySnapshots`）は保存済みの結果だけを使い、外の PDS に問い合わせない。反映はキューの中で、relay のホスト一覧の取得と DB・Tap の更新とともに毎周期行い、走査の終了を待たない。既存メンバーの DID も同じく解決し直すので、旧ホストの一覧が取れなくても、移動が確認できればメンバーから外れる。起動時は最初の走査を最大 30 秒待つ。
- relay のアカウント単位の通知（`#account`・`#identity`）と Tap の初回コミット: 同じホストの既存メンバーは従来どおり。新規・移動は、移動先のメンバー数が `RepoLimit` 未満で、relay がそのアカウントを知っていて throttled でない場合だけ追加する。

上限を上げない限り 1 ホスト 100 アカウントまでになる。上限を上げるのはオーナーの確認後に限る。上限を下げても既存メンバーは残る（relay も既存アカウントを再分類しない）。

禁止ドメインは relay の DB に保存され、申告されたホスト名の DNS の後置一致で効く（`bsky.network` は `*.host.bsky.network` の PDS と Bluesky の relay を含む）。運営主体の判定ではないため、別名の DNS 名や CNAME で申告されたホストは区別できない。導入時に `bsky.network` と `bsky.social` を登録する。第三者の公開 relay や問題のあるホストの依頼が来たら、そのドメインを都度追加する。禁止は新しい requestCrawl だけに効き（管理者の `register` にも効く）、登録済みのホストは `block` で外す。

管理スクリプト `production-relay.mjs` に、禁止ドメインの一覧・追加・解除（`domain-bans`・`ban-domain`・`unban-domain`）、ホストの上限変更（`limit`）と、上限を含む一覧（`list`）がある。

上限の見方: `list` の `RepoCount` は relay が把握しているアカウント数（throttled も含む）、`RepoLimit` が上限。`RepoCount` が `RepoLimit` に達すると新しいアカウントは relay で throttled になりイベントが止まる。ingest の一覧超過の警告は別条件（PDS の一覧の件数）。新規ホストの日次上限は relay のメモリ内の値で、relay の再起動で env の値に戻る。

`block` はホストを外すが、行は残り、同じホストからの再依頼は接続確認まで進み得る。再依頼自体を断るには `ban-domain` を使う。外したホストのメンバーの既存データ・通知は AppView に残り、関係があれば相手として追跡が続く。

ホストの累積: relay の管理一覧は blocked を含め 10,000 行までで、ingest はそれ以上の一覧を不完全として扱い membership の更新が止まる。8,000 行で ingest が `Relay host list is approaching the 10,000-row admin limit` を警告する。 ワイルドカードのハンドル DNS を持つ PDS は別名のホスト名でも登録でき（メンバーは増えない）、累積の主因になり得る。警告が出たときの対応はオーナーと決める。

Tap は relay と同じ Indigo `c6fa5eee` に固定する。`repos/add` は DID を解決し、公開 IP への接続に制限した transport で PDS の `getRepo` 全体を読み、署名を検証する。Tap の登録先はメンバーに限る。相手の追跡開始時に、DID が示す公開 PDS の `getRecord` で自己プロフィール、`listRecords` の降順先頭 20 件で投稿を補う。取得済みレコードは保持し、補充による通知は生成しない。一時障害は最大 6 時間間隔の指数バックオフで再試行を続ける。プロフィールの不在は投稿取得を妨げない。repo や DID の不在、停止・削除を確認したジョブは自動再試行を終了する。既存の一時障害ジョブは次の予定時刻に再評価し、同じ不在が確認できれば待機列から外れる。不在で終了した取得は、アカウントが再び active になったイベントを受け取るとやり直す。相手の live は公式 Jetstream の `wantedDids` と同じ 3 コレクションの `wantedCollections` で読み取る。相手の最初の live レコードでは DID とハンドルを照合して actor 行を初期化する。プロフィールの変更は Jetstream から反映する。identity/account イベントは継続して扱う。空集合時は接続せず、10,000 件を超えた分は警告しながら購読対象外となる。Jetstream は署名・MST の検証がなく、配信元を信頼する。再接続時は DB のカーソルから 5 秒巻き戻し、既処理の revision・時刻・CID を照合する。長期停止で配信元のリプレイ期間を超えた場合は、期間中のイベントをすべて復元できない。

相手から sunaba メンバーへのフォロー・いいねは通知やフォロワー数・いいね数に入らない。追跡中の相手の新規投稿に含まれるメンション・返信・引用と、新規リポストは通知対象。通知設定など AppView の通常の条件は適用される。相手の block、list、listitem、threadgate、postgate、feed generator、starter pack は取り込まないため、相手のブロック・リストに基づく制限や返信制限はこの AppView に反映されない。件数は結果整合で、同じ対象への同時書き込み中は差が出ることがある。

Tap の ACK は DB への書き込みと集計が終わってから返す。各ワーカーは DID ごとの順序を保ち、異なる DID は最大 4 フレーム並行で処理する。処理中の同じイベント ID は一度だけ適用する。再送待ちは 180 秒、outbox の目安は 4,000。Tap は取得した CAR をまとめて処理するため、実際の件数はこの目安を超えることがある。
### 引用先・返信先の取得

メンバーと追跡相手の取り込み済み投稿（初回取得の最大 20 件を含む）から、直接参照する引用先と返信の親・ルートを各投稿最大 3 URI まで取得する。作者の DID が指す HTTPS の PDS に公開 `com.atproto.repo.getRecord` を送り、投稿と不足している作者プロフィールを通知なしで索引に追加する。この経路で追加した投稿から参照をたどることはない。引用・返信を理由に Tap や Jetstream に作者を登録しない。既に独立した追跡関係がある作者は引き続き購読する。

Jetstream と同居するワーカーが URI を重複排除し、再確認を含め最大 4 件ずつ処理する。相手の初回取得と参照取得を合わせて PLC・PDS へのリクエスト開始を毎秒 1 件に抑え、同じ PDS のレコード取得は直列にする。リダイレクトは拒否し、応答は 8 秒・2 MiB まで。取得待ちの上限は全体 2,000 件、元作者と取得先の作者それぞれ 40 件、同じ URI につき元投稿 8 件。枠を超えたライブ参照は破棄する。URI や作者の不在は 7 日間キャッシュし、自動再試行を終了する。参照の一時障害は 10 回または初回失敗から 24 時間で止め、対象の作者を 7 日間キャッシュしてキューの枠を空ける。

参照だけで登録した投稿は、元の作成日時から 1 日後と 7 日後のうち、登録時点から見て将来の時点に最大 2 回だけ再確認する。既存のライブ台帳と CID を確認し、作者の PDS で不在なら索引から削除、CID が変わっていれば通知なしで更新する。停止中に両時点を過ぎていれば後者の 1 回だけ処理し、通信失敗の再試行は行わない。7 日を過ぎた後の編集・削除は、作者を別の関係で購読するまで反映されない。

一回限りの補充は、開始時点から直近 7 日に作成されたメンバー・相手の投稿が直接参照する欠損に限る。まず dry run で対象を確認する。実行ごとの新規キュー登録は既定 250、`--limit=N` で 1〜1,000 件、全実行を合わせて 5,000 件まで。期間・カーソル・累積登録数は DB に保存し、同じコマンドを繰り返すと前回の位置から再開する。キューが満杯ならカーソルを保持して止める。`before` と `after` は各実行の前後で同じ参照集合に対して数えた欠損で、取得は非同期のため完了後は dry run で再計測する。

```bash
cd /opt/sunaba/sunaba-prod
scripts/production-compose exec -T jetstream node backfill-referenced-records.mjs </dev/null
scripts/production-compose exec -T jetstream node backfill-referenced-records.mjs --apply --limit=250 </dev/null
```

参照取得・再確認を止める場合は Jetstream コンテナ内で `/tmp/sunaba-reference-paused` を作成する。処理中のバッチが終わると参照先へのリクエストを止め、補充コマンドも中断する。相手の初回取得とライブ購読は継続する。再開する場合は停止ファイルを削除する。ファイルはコンテナを再作成すると失われるため、再作成予定がある場合は `SUNABA_REFERENCE_PAUSE_FILE` を永続化した場所に設定する。

```bash
scripts/production-compose exec -T jetstream touch /tmp/sunaba-reference-paused </dev/null
scripts/production-compose exec -T jetstream unlink /tmp/sunaba-reference-paused </dev/null
```
### フォロー外からの通知

`jetstream-inbound` を有効にすると、公式 Jetstream を DID で絞らず、post・like・repost・follow のコミットと台帳にある作者の account/identity を読みます。AppView に索引する書き込みは、現時点の sunaba メンバー宛てに限定します。投稿は返信の親・ルート、引用、メンション、いいねは元投稿と `via` の宛先を確認します。追跡中の相手からのいいね・フォローもこのサービスで扱います。相手の post/repost は既存の Jetstream と URI・CID・リビジョンで重複排除します。これらの通知を理由に相手を追跡に加える処理はありません。

独立レビューと staging 試験が通った revision の `scripts/build-images appview-ingest` を ビルド用ホストで実行し、配布前後で RootFS を照合します。AppView の固定ソースと Sunaba の frozen lock から worker イメージを作ります。分離後は `PRODUCTION_APPVIEW_INGEST_IMAGE` を指定します。旧イメージ ID と Compose・env を保全し、取り込みワーカーに新イメージを指定します。以下の順序で `ingest` のテーブル作成と healthy を確認し、`jetstream`、ops 用イメージの確認、新しい inbound の順に進めます。

```bash
scripts/production-compose --profile inbound-notifications config --quiet
scripts/production-compose up -d --no-deps --wait ingest
scripts/production-compose up -d --no-deps --wait jetstream
scripts/production-compose run --rm -T --no-deps ops node prune-inbound.mjs --dry-run
scripts/production-compose --profile inbound-notifications up -d --no-deps --wait jetstream-inbound
scripts/production-compose --profile inbound-notifications exec -T jetstream-inbound node -e 'fetch("http://127.0.0.1:3000/health").then(async r=>{console.log(await r.text());if(!r.ok)process.exitCode=1})'
```

`indexed`・`deleted` はプロセス起動後の取り込み数。`profilePending`・`profileFailed` は待機・上限到達の DB 件数。`capped` は作者の日次枠、`invalid` は入力制限や検証失敗、`poisoned` は 3 回失敗したフレームの件数です。連続 10 件目はカーソルを進めず、再試行中は degraded で 503 を返します。フレーム処理が 120 秒進まない場合も 503 です。`lastFrameAt` は最終処理時刻（接続直後は接続時刻）、`compressedBytes` は WebSocket の圧縮ペイロードの累積バイト数。`cpuMicros.user` と `cpuMicros.system` は Node プロセス起動後の累積 CPU 時間（µs）で、差の合計を測定区間の µs で割ると 1 コアに対する使用率になります。384 MiB を上限とし、作者ごとの新規・更新索引は取り込み時刻の UTC 日あたり 200 件です。削除とアカウント状態は日次枠に含めません。

health が 200 でも `poisoned` の増分を定期監視し、増加や `Poisoned inbound frame skipped` の WARN を通知します。一部のコレクションだけ繰り返し失敗すると、間に成功が入ってブレーカーが作動しない場合があります。

`Inbound poison limit reached` の同じ `timeUs` で停止が続く場合は、まず DB・デプロイ不整合・接続先の障害を直して再試行します。単一フレーム固有の恒久的な失敗と確認でき、同じ時刻のフレームを取り込めないことを了承した場合に限り、inbound を停止して AppView DB と現在のカーソルを保全し、下記を実行します。履歴が残っていることが前提です。Jetstream への再購読位置は保存値から 5,000,000 µs を引くため、保存値を `timeUs + 5,000,001` にして、実際の要求位置を `timeUs + 1` にします。該当時刻のイベントは放棄されます。公式接続先・counterpart のカーソルは変更しません。

```bash
set -euo pipefail
: "${POISON_TIME_US:?Inbound poison limit reached ログの timeUs を設定}"
[[ $POISON_TIME_US =~ ^[0-9]{16}$ ]]
scripts/production-compose --profile inbound-notifications stop jetstream-inbound
umask 077
cursor_backup=$(mktemp "${SUNABA_BACKUP_ROOT:-/var/backups/sunaba}"/inbound-cursor.XXXXXXXX)
scripts/production-compose exec -T postgres psql -XAt -v ON_ERROR_STOP=1 -U postgres -d appview \
  -c "SELECT time_us FROM sunaba_jetstream_cursor WHERE stream = 'inbound'" > "$cursor_backup"
grep -Eq '^[0-9]+$' "$cursor_backup"
saved=$(cat "$cursor_backup")
[[ $saved -le $POISON_TIME_US ]]
scripts/production-compose exec -T postgres psql -X -v ON_ERROR_STOP=1 -U postgres -d appview \
  -v "saved=$saved" -v "poison_us=$POISON_TIME_US" <<'SQL'
BEGIN;
UPDATE sunaba_jetstream_cursor SET time_us = :'poison_us'::bigint + 5000001
WHERE stream = 'inbound' AND time_us = :'saved'::bigint
RETURNING time_us AS new_cursor \gset
COMMIT;
SQL
scripts/production-compose --profile inbound-notifications up -d --no-deps --wait jetstream-inbound
```

起動後は health が 200 になり、カーソルが再び進むことを確認します。復旧しない場合は inbound を止め、障害の原因と保全したカーソルを照合します。

オーナー決定に従い、PDS が報告する停止・削除は既存のメンバーと同様にホスティング状態として反映し、モデレーションのラベルには公式を使いません。台帳の作者は Jetstream の deactivation・suspension・takedown を AppView の upstream status に反映します。deleted は台帳のレコードを削除して作者を非表示にし、後着のコミットはアクティブ化を確認するまで取り込みません。アクティブ化後は以降のイベントを取り込みます。identity でハンドルを再検証し、逆引きが成立しない間は上限付きで再試行します。公式ラベラーを購読せず、外部作者や投稿への処置は sunaba の Ozone で行います。公式アカウントへの書き込みはありません。適用後は sunaba の Ozone から外部の試験作者・投稿に `!hide` 単独を付け、通知・プロフィール・投稿の表示を確認し、取り消して表示が戻ることを確認します。

一時停止は下記の `stop` だけを実行します。再開時は保存カーソルの 5 秒前から再購読し、Jetstream 側に残っている範囲を再生します。保持期間を越えた不通やエンドポイントの履歴欠落では、通知・削除・アカウント状態の欠けを自動修復できません。カーソルの時刻と停止期間を照合し、履歴を連続して読めなかった場合は放置せず、現状を保全した上で台帳を取り除き、再開時点から受信します。

```bash
scripts/production-compose --profile inbound-notifications stop jetstream-inbound
# 恒久停止、または欠損した台帳を再作成する場合のみ。先に AppView DB を保全する。
scripts/production-compose run --rm -T --no-deps ops node prune-inbound.mjs --dry-run
scripts/production-compose run --rm -T --no-deps -e SUNABA_INLINE_AGGREGATES=true ops node prune-inbound.mjs --apply
```

取り除き処理は台帳に記録した URI を索引の削除処理に通し、集計も更新します。現在のメンバー、追跡中の相手の post/repost/profile、参照取得に属するレコードは保持します。処理後、台帳とプロフィールジョブ、inbound のカーソルを消します。前版イメージに戻す場合はこの処理を終えてから戻します。

### worker イメージの更新と戻し方

承認済み worker イメージの RootFS と配布ファイルを照合し、旧イメージ ID、旧 Compose およびイメージ指定を手元の退避先に固定する。イメージ ID は次のコマンドで取得できる。戻すときまでそのイメージを保持する。

```bash
cd /opt/sunaba/sunaba-prod
docker inspect --format '{{.Image}}' "$(scripts/production-compose ps -q ingest)"
```

`PRODUCTION_APPVIEW_INGEST_IMAGE` に承認済みイメージを指定する。新しい `ingest` がテーブルを作成するため、healthy を待ってから `jetstream` を更新する。稼働中の PDS・Web・Ozone には依存先として再作成をかけない。

```bash
scripts/production-compose config --quiet
scripts/production-compose up -d --no-deps --wait ingest
scripts/production-compose up -d --no-deps --wait jetstream
scripts/verify-production
```

戻す場合は、退避先の Compose、イメージ指定と固定した旧イメージを戻し、同じ順序で `ingest` と `jetstream` を再作成する。作成したテーブルと索引データは保持する。

### ingest の Tap 監視

`ingest` の `/health`（待受アドレス `127.0.0.1`、ポート `3000`、パス `/health`）は `tapOutbox` と `tapResync` を返す。Tap に接続できない場合は取得できない件数が `null` になるため、監視側では 0 件と区別して欠測として扱う。

```bash
scripts/production-compose exec -T ingest node -e 'fetch("http://127.0.0.1:3000/health").then(async response => {
  if (!response.ok) throw new Error("HTTP " + response.status)
  console.log(await response.json())
})'
```

### Ozone ラベル配信の監視

`labels` の `127.0.0.1:3000/health` に `labels` オブジェクトがある。監視 timer は `labels` コンテナのネットワーク名前空間に入り、`http://127.0.0.1:3000/health` の `.labels` を読む。HTTP ステータスは Ozone WebSocket の接続判定を使う。各 DB の監視値は成功・失敗とも30秒キャッシュし、同時リクエストは1回分の照会を共有する。

| 値 | 意味 |
| --- | --- |
| `ozone_latest_seq` | Ozone のラベルの最大 seq。ラベルが0件なら0 |
| `appview_latest_seq` | labels が AppView に保存した発行元の cursor |
| `appview_last_received_at` | cursor を進めたバッチを受け取った UNIX 秒。旧行は次の新規バッチまで null |
| `listen_connected` | Ozone DB に `LISTEN label_channel` を最後に実行した専用の idle セッションがあるとき true、見つからないとき false |

取得できない値は null。seq の差は欠番を含むため、未配信件数の代わりには使わない。差の継続と LISTEN の喪失を観測し、null が続く場合は監視用接続を確認する。無イベント時は受信時刻が進まない。

監視用の読み取り専用ロールと関数は `config/ozone-label-health.sql` で作り、`SUNABA_OZONE_LABEL_HEALTH_DB_URL` に接続先を設定する。Ozone DB の復元で `pg_restore --no-owner --no-privileges` を使った場合や、新クラスタでロールが失われた場合は、Ozone のマイグレーション後にこの SQL を再適用し、reader にパスワードを設定して `labels` から4項目を再確認する。

## 常設の動作確認アカウント

公開後に `sunaba-test.sunaba.io` を一度だけ作成する。本番ホストの `env/test-account.json` を 0600 で作り、専用のメールとパスワードを JSON の `email` と `password` に保存する。履歴や端末に値を出さないよう、`umask 077` でエディターを使う。アカウントと認証情報は本番にのみ置く。

```bash
cd /opt/sunaba/sunaba-prod
scripts/verify-production --create-test-account
scripts/verify-production --write-test
```

作成モードは PDS 管理 API で単回招待コードを発行し、アカウントと「sunaba の動作確認用アカウント」のプロフィールを作り、自己ラベル `!no-unauthenticated` を設定する。アカウント作成後にプロフィール保存だけ失敗した場合は `scripts/verify-production --configure-test-account` で再設定する。

書き込みモードは同じアカウントの投稿、返信、いいね、自己フォローによる通知と、sunaba Ozone のラベル反映を確認する。固定版 AppView は自己返信・自己いいねの通知を抑制するため、通知の検査には自己フォローのレコードに対する通知を使う。終了時は試験ラベルの解除と、その実行で作ったフォロー・いいね・返信・投稿の削除を試みる。停止などで残った場合は `sunaba-test.sunaba.io` の試験実行ログに記録された URI を確認して削除し、Ozone でその試験ラベルを解除する。常設アカウントは保持する。公式側の相手はフォローせず、手動確認も sunaba 内（sunaba の人）に限定する。

## 画像 CDN

画像サービスは `compose.production.yaml` の `cdn` profile にあり、NGINX・imgproxy・blob 検証サービスからなる。新サービスはホストポートを開けない。NGINX だけを Traefik に接続し、imgproxy は内部ネットワーク、blob 検証サービスは AppView の内部ネットワークにも接続する。メモリは NGINX 128 MiB、imgproxy 1.5 GiB、blob 検証 128 MiB を見込む。

1. 下記の専用キャッシュ領域を用意する。
2. `env/production.env` に `CDN_TRUSTED_PROXY=traefik` を設定する。NGINX の起動時に `traefik_network` 上の Traefik の DNS 別名を解決し、未設定、別名の誤記、DNS 解決失敗では起動を停止する。Traefik が未信頼の外部 `X-Forwarded-For` を破棄する設定を確認する。
3. `scripts/production-compose --profile cdn --profile cdn-routes config --quiet` で構成を検査し、`scripts/production-compose up -d --wait cdn-blob imgproxy cdn` を実行する。`scripts/production-compose exec -T cdn wget -S -O /dev/null http://127.0.0.1:8080/img/feed_thumbnail/plain/<did>/<cid>` で既知画像の 200 を確認する。外部 CDN（Cloudflare）の対象キャッシュはこの時点で bypass にしておく。
4. `scripts/production-compose up -d cdn-route cdn-compat-route` で画像ルーターを有効にする（`cdn-routes` profile のサービス）。`cdn-route` は `cdn.sunaba.network` の `/img/`、`cdn-compat-route` は旧 `api.sunaba.network` の `/img/` を、どちらも優先度 200 で画像サービスへ送る。公開 HTTPS で画像の内容・ヘッダと MISS→HIT を確認する。

公開 XRPC（`api.sunaba.network`）は、既定サービスの `appview-route`（優先度 100）が常駐 API の `api-cdn` へ送る。`appview-route` は profile を持たないので、サービス名を付けない `up -d` でも起動し、`api-cdn` が healthy になるまで待つ。`api-cdn` は `BSKY_CDN_URL=https://cdn.sunaba.network/img` を設定済みで、Ozone の `depends_on` と daemon の `OZONE_APPVIEW_URL` も `api-cdn` を指す。API 本体の更新は `api-cdn` だけを `up -d --no-deps --wait api-cdn` で再作成する。

`scripts/build-images appview-cdn` は標準の API ターゲットに CDN 用の配布タグを付ける。`CDN_APPVIEW_IMAGE` で `api-cdn` のイメージを指定できる。画像のサムネイル・保存の契約は `tests/test_cdn.py` で検証する。

切り戻しは対象ごとに分ける。

- **画像ルーター**: `scripts/production-compose --profile cdn-routes stop cdn-route cdn-compat-route` で画像の公開経路を止める。旧画像実装の形式と `download` の動作は異なるため、公開済みの URL を完全に維持する切戻しでは、直前の CDN 設定とイメージを復元する。表現を変更した後は下記の purge を行う。
- **API のイメージ**: 更新前のイメージ ID を固定したタグで保持し、`CDN_APPVIEW_IMAGE` にそのタグを指定して `up -d --no-deps --wait api-cdn` を実行する。公開 XRPC のルーターは `appview-route` のまま変わらない。
- **API の経路**: `appview-route` を止めると、同じホストの旧ルーター（`sunaba-prod-api` サービス）が使われる。ただしサービス名なしの `up -d` は `appview-route` を再び起動するので、経路を戻す作業では対象サービスを明示する。旧 API サービスを稼働させたまま戻す具体的な手順は、本番環境ごとの運用手順に残す。

公開 HTTPS では Traefik が連続スラッシュやドットセグメントを正規化し、有効なパスに収束する画像は 200 を許容する。ルーター選択と転送に同じ正規形を使い、NGINX は到達したパスを再検査して正規化済み DID・CID・形式でキャッシュを参照する。正規化で `/img/` の外へ出るリクエストは画像ルーターの対象外。Cloudflare のパス変種は別のキャッシュエントリーになり得る。NGINX 直達の試験は `//` と `/./` の拒否を維持する。

切替後、既知画像の URL を使い、両ホストで `curl --path-as-is` による公開 HTTPS の確認を行う。通常パス、DID の `%3A`、`/plain//`、`/plain/./` は同じ画像になる。二重エンコード（`%253A`）、エンコードされたスラッシュ・`@`（`%2F`・`%40`）、大文字の形式接尾辞、余分なパスは 400 を確認する。Traefik 自身が拒否したリクエストには Traefik のエラー応答が返る。

### 専用キャッシュ領域

ディスクを使い切らないよう、画像キャッシュはループバックの ext4 など専用のファイルシステムに置く。キャッシュ領域の使用率、ループイメージのあるファイルシステムとログ保存先の空き容量は、アクセスログの採取サービスが記録する。キャッシュ領域の使用率が 85% を超えた場合、マウントを確認できない場合、またはホスト側の空きが 12 GiB を下回った場合、採取サービスが journal に警告を記録する。既存の専用 LV を使う場合も、同じマウント先と配下の `data` を使う。以下は新規のループバックファイルに 6 GiB を割り当てる例。root で実行し、選んだ配置先に 6 GiB を常時割り当てられることを確認する。既存のファイル、デバイス、マウントが見つかったら中止する。

```bash
set -eu
cache_image=${SUNABA_CDN_IMAGE_DIR:-/var/cache/sunaba-cdn}/cache.ext4
cache_mount=${SUNABA_CDN_CACHE_DIR:-/opt/sunaba/cdn-cache}
install -d -m 0700 "$(dirname "$cache_image")"
install -d -m 0755 "$cache_mount"
df -h "$(dirname "$cache_image")" /var/lib/docker
test ! -e "$cache_image"
test ! -e "$cache_mount/data"
if findmnt --mountpoint "$cache_mount" >/dev/null; then exit 1; fi
(umask 077; set -C; : >"$cache_image")
fallocate -l 6G "$cache_image"
mkfs.ext4 -F -E nodiscard -m 0 -L sunaba-cdn-cache "$cache_image"
```

既存エントリとの重複がないことを確認し、`/etc/fstab` に次の 1 行を登録する（パスは上の変数の値に置き換える）。

```fstab
/var/cache/sunaba-cdn/cache.ext4 /opt/sunaba/cdn-cache ext4 loop,nodev,nosuid,noexec,nofail 0 0
```

マウントと確認が成功してから、ファイルシステム内だけに Compose の bind 元を作る。公式 NGINX イメージの root プロセスがキャッシュディレクトリを作成し、worker に所有権を設定する。

```bash
mount /opt/sunaba/cdn-cache
findmnt --mountpoint /opt/sunaba/cdn-cache -o TARGET,SOURCE,FSTYPE
losetup -j /var/cache/sunaba-cdn/cache.ext4
install -d -o root -g root -m 0755 /opt/sunaba/cdn-cache/data
df -h /opt/sunaba/cdn-cache/data /var/lib/docker
```

CDN 起動前に毎回 `findmnt --mountpoint /opt/sunaba/cdn-cache` と `test -d /opt/sunaba/cdn-cache/data` を実行し、失敗したら中止する。別の配置先は `CDN_CACHE_DIR` にマウント配下のディレクトリを指定する。既存の同名 volume がある場合は `docker volume inspect sunaba-prod_cdn-cache --format '{{index .Options "device"}}'` で一致を確認する。再起動時にマウントできなければ下層のディレクトリに bind 元の `data` が存在しないため、Docker の CDN 起動も失敗する。復旧はマウントの確認から再開する。

#### キャッシュ領域の撤去

まず画像ルーターと外部 CDN を有効にした API のルーターを旧系に戻し、公開画像の 200 を確認する。`scripts/production-compose stop cdn imgproxy cdn-blob` で専用領域を使うサービスを止める。`scripts/production-compose rm -f cdn` と `docker volume rm sunaba-prod_cdn-cache` で停止済み CDN とキャッシュ volume の bind 定義を除去し、`findmnt --mountpoint` で対象の ext4 とループデバイスを確認してから `umount` を実行する。アンマウントに失敗した場合は、利用中のコンテナを特定して停止を確認してから再実行する。

作業の開始時に `/etc/fstab` の控えを 0600 で保存しておき、それと照合して、今回追加した 1 行だけを取り除く。他の変更は保持する。`findmnt --mountpoint` が何も返さず、`losetup -j` で参照が残っていないことを確認してから `unlink` でループイメージを削除する。通常のルーター切戻しだけなら、専用領域を保持したまま再切替できる。

### 容量・レート制限

- 変換キャッシュは上限 5 GiB、残り 512 MiB を下回ると削除を進める。Content-Length が未確定か 8,000,000 bytes 超の画像はメモリから配信し、NGINX のディスクへ保存しない。専用ファイルシステムが書き込みの物理上限になる。起動直後は `scripts/production-compose exec -T cdn df -h /var/cache/nginx` とホストの `df -h` でキャッシュ領域・ループイメージ・ログ保存先を照合する。
- NGINX は IP ごと 60 req/s・同時 80、全体 240 req/s・同時 192。超過分は IP ごと 96 件・全体 256 件の burst まで待たせ、IP ごと最初の 20 件・全体最初の 60 件は追加の遅延なしで通す。imgproxy は並列 2・待機 80、待機を含む処理期限 40 秒。枠を超えた場合は 429、処理期限超過や変換側の一時障害は 503 で、いずれも空本文・`no-cache`。調整箇所は `config/cdn/nginx.conf.template` と `compose.cdn.yaml`。
- Cloudflare 経由の origin 側 IP は Cloudflare のエッジ IP になる。閲覧者単位の制限は Cloudflare で適用する。Traefik を再作成したときは `scripts/production-compose exec -T cdn nginx -t` と `scripts/production-compose exec -T cdn nginx -s reload` で DNS 別名を再解決する。
- 25 MP の入力上限と 1.5 GiB のメモリ上限を維持する。同時処理の枠は 1 つの接続元が占有すると他の利用者が最大約 35 秒待つことがあり、Cloudflare の IP 単位レート制限で緩和する。切替直後は cold の変換時間、HIT 率、429/503 と imgproxy のメモリを合わせて確認する。

キャッシュ MISS 中にクライアントが接続を閉じると、変換が途中で終了してキャッシュに入らない場合がある。同じ画像への次の要求は再変換される。スクロール時などに `200 0 MISS` と imgproxy のクライアント中断が継続して増える場合は、変換負荷と合わせて確認する。

### アクセスログの集計

root で次を実行します。Traefik のアクセスログは `$SUNABA_TRAEFIK_LOG_DIR` に置く。観測開始は最後の API/CDN 切替または Cloudflare 設定変更のうち、後の時刻です。

```bash
/usr/local/libexec/sunaba-accesslog/sunaba-accesslog.py report --end latest
# 観測終了時刻を ISO 8601 で指定する例
/usr/local/libexec/sunaba-accesslog/sunaba-accesslog.py report --hours 24 --end 2026-01-01T12:00:00+09:00
```

既定は実行時点までの 24 時間です。最新の圧縮済みログまで観測できる `--end latest` を使う場合も、出力の `start` が観測開始以降であることを確認します。窓は UTC の `[start, end)` で、応答完了時刻（`StartUTC + Duration`）を使います。圧縮は `delaycompress` で 1 世代遅れるため、実行時点や指定時刻までのログが未採取なら次の回転・採取を待ちます。

- `coverage.complete` が `true` であることを確認します。両端の有無と欠損時間帯は `coverage` に出ます。終了コードは 0 が窓全体を観測済み、2 が欠損あり、1 が読み取り等の失敗です。欠損判定は Traefik 全体の応答時刻を使い、隣接ログの 1 分以内の間隔は連続と扱います。
- `routes` の `api.sunaba.network` の `/xrpc` と `/img/`、`cdn.sunaba.network` の `/img/` それぞれの `requests`、`statuses`、`5xx_pct` を確認します。5xx 率は Traefik の応答ステータスに対する百分率です。0 件の場合は `null` となるので、その経路の合成プローブも照合します。Cloudflare のエッジ HIT は Traefik に届かないため、公開合成プローブを併用します。
- `legacy_selected` は Traefik が旧 API サービスを選択した件数です。サービス名がない場合は旧 API のルーター名で判定します。うち旧 API が HTTP 応答を返した件数は `legacy_responded` です。内部ネットワークからの直接利用元は Ozone と CDN の切替手順で確認します。

### アクセスログ timer の設置と解除

レビュー済みの checkout で root として実行します。`sunaba-accesslog.py` と同じディレクトリに `sunaba_host_env.py` を置く。unit は `ProtectSystem=strict` で動くため、Traefik のログディレクトリは drop-in の `ReadOnlyPaths=` で読み取り専用として明示する。`ReadOnlyPaths=` は書き込みを禁じるだけで、読み取りの権限や可視性を与えるものではない。ログを読めることは通常のファイル権限（root 実行）で確保する。drop-in に書く実効パスは、ホスト env と同じ解決を行う `print-config` の出力から取る。

```bash
set -euo pipefail
install -d -o root -g root -m 0755 /usr/local/libexec/sunaba-accesslog
install -o root -g root -m 0755 scripts/sunaba-accesslog.py /usr/local/libexec/sunaba-accesslog/
install -o root -g root -m 0644 scripts/sunaba_host_env.py /usr/local/libexec/sunaba-accesslog/
install -o root -g root -m 0644 config/sunaba-accesslog.{service,timer} /etc/systemd/system/
# 実効パス（ホスト env と既定値を解決した値）を取得する。空なら中止する。
log_dir=$(python3 /usr/local/libexec/sunaba-accesslog/sunaba-accesslog.py print-config |
  sed -n 's/^SUNABA_TRAEFIK_LOG_DIR=//p')
test -n "$log_dir"
test -d "$log_dir"
install -d -o root -g root -m 0755 /etc/systemd/system/sunaba-accesslog.service.d
printf '[Service]\nReadOnlyPaths=%s\n' "$log_dir" \
  > /etc/systemd/system/sunaba-accesslog.service.d/paths.conf
systemctl daemon-reload
systemctl show -p ReadOnlyPaths sunaba-accesslog.service
systemctl enable --now sunaba-accesslog.timer
systemctl start sunaba-accesslog.service
systemctl list-timers sunaba-accesslog.timer
journalctl -u sunaba-accesslog.service -n 50
```

`SUNABA_HOST_ENV` で別のホスト env を使う場合、sudo や systemd を通すと変数は引き継がれない。unit には `Environment=SUNABA_HOST_ENV=…` を drop-in で与え、`print-config` も同じ変数を付けて実行する。

10 分ごとに回転済みの `access.log.N.gz` を読み、対象の 2 ドメインとそのサブドメインのリクエスト行を `/var/log/sunaba-access`（root 専用）に gzip で保管します。回転ファイルごとに保管し、最終応答から 49 時間を過ぎたファイルと、合計 256 MiB を超える分の古いファイルを削除します。初回は Traefik 側に残る分から観測を開始します。運用者は `journalctl -u sunaba-accesslog.service -p warning` と最新の採取件数を確認します。 採取サービスの失敗状態は `systemctl --failed` で確認し、失敗時は `journalctl -u sunaba-accesslog.service` で原因を確認します。

解除時は timer と採取サービスを停止し、設置した unit とスクリプトを外します。アクセスログの保管ディレクトリは保持します。

```bash
systemctl disable --now sunaba-accesslog.timer
systemctl stop sunaba-accesslog.service
rm /etc/systemd/system/sunaba-accesslog.{service,timer}
rm -r /etc/systemd/system/sunaba-accesslog.service.d
rm /usr/local/libexec/sunaba-accesslog/sunaba-accesslog.py /usr/local/libexec/sunaba-accesslog/sunaba_host_env.py
systemctl daemon-reload
```

### Cloudflare と takedown

CDN ホストでは、Cloudflare ゾーンの **Caching → Cache Rules** で次の条件のキャッシュ規則を使います。Cloudflare を経由しない `api.sunaba.network` の互換経路は、共有キャッシュとして NGINX のみを使います。

```text
(http.host eq "cdn.sunaba.network"
 and starts_with(http.request.uri.path, "/img/")
 and http.request.method in {"GET" "HEAD"})
```

| 設定 | 値 |
|---|---|
| Cache eligibility | Eligible for cache。切替中・purge 中は同じ式で Bypass cache を適用 |
| Edge TTL | Use cache control-header if present, bypass cache if not（API `bypass_by_default`） |
| Status code TTL | 400–599 の範囲を No cache storage（API `-1`）。200 にはステータス別上書きを入れない |
| Browser TTL | Respect origin |
| Cache Key | 既定。ホスト、パス、大文字小文字と形式接尾辞を保持 |
| Serve stale content while revalidating | Off |

Edge TTL は表のとおりオリジンの Cache-Control に従う設定にし、Cache Reserve、Polish と画像形式の自動変換を無効にします。200 の origin ヘッダは `public, max-age=300, s-maxage=1500` です。設定後に CDN ホストで同一 URL の 200 が `CF-Cache-Status: MISS` → `HIT` になること、Tiered Cache でも `Age` が 1500 秒を超えないこと、400・404・429・503 が保存されないことを必ず確認します。NGINX の 30 分、edge の 25 分、ブラウザの 5 分を合計して最大 1 時間です。 [Cloudflare Cache Rules の設定](https://developers.cloudflare.com/cache/how-to/cache-rules/settings/)

閲覧者 IP 単位の制限は **Security → WAF → Rate limiting rules** で CDN ホストと `/img/` に一致する規則を管理します。Method がプランで利用できれば上記と同じ式を使用し、利用できなければ host と path の条件を使用します。計数は IP 単位、初期値は 200 件 / 10 秒、動作は Block、適用時間は 10 秒を選びます。プランが対応していればキャッシュ HIT を計数から除きます。閾値または期間の選択肢が異なる場合は、40 件の初回 burst が通る値を選びます。 [Cloudflare Rate Limiting Rules](https://developers.cloudflare.com/waf/rate-limiting-rules/)

1. blob 単位の takedown は内部 AppView の `/blob/<did>/<cid>` が 404 になることを確認します。アカウント停止では AppView の認証なし `app.bsky.actor.getProfile` が DID を返さないことを確認します。新規変換では blob 検証サービスが active actor を確認してから取得します。オーナーは CDN ホストを Cloudflare で bypass にします。
2. `env/production.env` の `CDN_CACHE_GENERATION` を新しい英数字の値に変更します。既存 NGINX の再読み込みには、同じ値を設定した次のコマンドを使います。設定テストと再読み込みが成功してから、NGINX 経由で対象 DID/CID の画像が 404 になることを確認します。世代値は再利用しません。旧世代のファイルは inactive 期限または容量による削除まで残ります。全件が cold になるので 429/503 と HIT 率を確認します。

   ```bash
   scripts/production-compose exec -T -e CDN_CACHE_GENERATION=v3 cdn sh -ec '
     envsubst "\$CDN_CACHE_GENERATION \$CDN_TRUSTED_PROXY" </etc/nginx/templates/default.conf.template >/tmp/cdn-next.conf
     cp /etc/nginx/conf.d/default.conf /tmp/cdn-prev.conf
     cp /tmp/cdn-next.conf /etc/nginx/conf.d/default.conf
     if ! nginx -t || ! nginx -s reload; then
       cp /tmp/cdn-prev.conf /etc/nginx/conf.d/default.conf
       exit 1
     fi
   '
   ```
3. 旧 NGINX worker の終了と Cloudflare bypass を確認したら、オーナーが CDN ホストを purge します。API ホストの互換経路は NGINX の世代変更で無効化されます。プランがプレフィックス purge に対応しない場合は、オーナーが影響範囲を確認した上で対象ホストの purge を行います。クエリ、符号化、接尾辞の全変種を消す必要があります。公開 URL の 404 を確認後にキャッシュを再有効化します。ブラウザに保存された応答は最大 300 秒で期限切れになります。 [Cloudflare キャッシュ無効化](https://developers.cloudflare.com/cache/guides/invalidate-cache/) · [Cloudflare Purge API](https://developers.cloudflare.com/api/resources/cache/methods/purge/)
