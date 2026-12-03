# suwako のバックアップと復元

切替前の完全な旧世代は `/srv/backup/sunaba/<UTC>-pre-cutover/`、定期世代は `<UTC>-production/` に置く。ディレクトリは 0700、ファイルは 0600。全 inspect、DB dump、env、鍵、オブジェクト一覧、ハッシュは suwako 上に置く。世代内の `FILES.tsv` でサイズ、`SHA256SUMS` で内容を確認する。`.partial.*` は失敗時の調査用で、`*-pre-cutover-local` は S3 を含まない調査用の世代。

## 手動実行

suwako で root として実行する。Bash、Python 3（SQLite 対応）、jq、GNU coreutils、Docker が必要。S3 読み取りにはローカルにある `rclone/rclone:latest` を利用する。運用時に監査済みのイメージ ID を `SUNABA_RCLONE_IMAGE` に指定できる。スクリプトは自動 pull しない。

```bash
scripts/backup-legacy
scripts/restore-test-production --legacy
scripts/backup-production
scripts/restore-test-production
```

切替直前に旧バックアップと復元試験を繰り返す。旧イメージは起動中または作成済みのコンテナが参照する ID で保存し、tar の manifest と構成・レイヤーを照合する。Postgres は DB ごとの custom dump と `pg_dumpall`、PDS は WAL を含めてオンライン SQLite バックアップした 3 DB と actors の tar を保管する。稼働中の actors・複数 DB・S3 は単一時点のトランザクションを共有しない。最終世代の採取時刻と対象への書き込みを切替担当と調整する。

新構成は Compose project `sunaba-prod`、配置先 `/srv/compose/sunaba-prod`、サービス `pds` と `postgres`、PDS のホスト bind は `data/pds`。DB は relay、tap、appview、bsync、ozone。PDS の稼働設定から S3 の接続先を取得し、上書きや削除を S3 に送らず、前世代にある一致済みオブジェクトはローカルからコピーする。比較可能なハッシュがない場合には rclone のサイズ照合が適用される。成功した世代には現行オブジェクトが揃い、過去のオブジェクト版は含まれない。失敗した世代は自動選択や削除の対象外になる。

新世代は直近のバックアップ日 14 日分と ISO 週 8 週分を保持する。日次と週次に同じ世代が該当する場合は共用する。旧世代は手動管理。新世代は S3 の現在サイズを各世代で消費するため、世代数は実測サイズとディスクの余力に合わせる。空き 100 GB とメモリ 40 GiB を作業の前後で確認する。カーネル OOM、既存コンテナの状態変化、保全中の旧 PDS の永続ファイル突合不一致は失敗として扱う。

`config/sunaba-backup.service` と `.timer` は切替後用の雛形。配置先とイメージを確定し、初回の手動バックアップ・隔離復元を通してから、承認を得て対象ホストの systemd に登録する。

## 復元試験

`scripts/restore-test-production` は世代のハッシュを検証し、専用の internal ネットワーク上で DB dump を空の Postgres へ戻す。PDS はコピーしたデータで起動し、レポジトリ情報、CAR、blob の参照を読む。旧世代では新 Ozone の起動時マイグレーションとヘルス、旧新両 PDS での読み出しも確認する。外部 crawler と spaces migration を無効にし、S3 のオブジェクトを取得せず世代中の blob の CID を再計算する。DB、PDS、ネットワークは終了時に撤去し、検査ログを保管先に残す。

### 2026-12-03 のリハーサル

`20261203T071630Z-pre-cutover-local` に 11 イメージと 13 コンテナの inspect、旧 Postgres の 6 DB、PDS と設定を保全した。SHA256 一覧の 68 ファイルを照合した。旧 moderation を戻した新 Ozone はマイグレーション後に healthy となり、既存 8 テーブルの行数はすべて一致した。旧版・新版 PDS ともに 2 アカウントの CAR は 274,783 B と 724 B で、blob 参照はそれぞれ 15 件と 0 件だった。

S3 は suwako から HTTP 503 を返した。オブジェクト一覧とコピー、バージョニング・ライフサイクルの判定、実データの CID 照合は保留。再実行して完全な旧世代と CID 照合を得るまで切替前の保全は未完了。新本番のバックアップと復元試験は稼働後に行う。

## 実際の復旧

復元先は、退避済みの稼働データとは別の場所を選ぶ。公開開始前に鍵と DB の組が一致し、停止中または切替中の新しい書き込みの扱いを確認する。

1. **PDS**。検証済みの世代から `pds/{account,sequencer,did_cache}.sqlite` を空のデータディレクトリにコピーし、`tar -xf "$generation/pds/actors.tar" -C "$restored_pds"` で actors を展開する。旧 data はディレクトリごと退避し、SQLite の旧 WAL/SHM が新しいコピーに混ざらないようにする。UID、GID、キー・DB ファイルの権限を実行ユーザーと照合してから bind を切り替える。
2. **Postgres**。対象イメージと同じメジャー版で空 DB を作る。新構成はサービス DB に対応するログインロールを env から復元する。`docker exec -i "$restored_pg" pg_restore -U postgres --exit-on-error --no-owner -d "$db" < "$generation/postgres/$db.dump"` のように DB ごとに復元する。旧構成では `all.sql` に role・権限・DB 定義も含まれる。新規クラスタに一括適用する場合は、初期 superuser 名と role の重複を先に確認する。Ozone の旧 DB を新イメージに開かせる前にマイグレーション前世代を確保する。
3. **S3**。まず対象バケットの現在のオブジェクトと同じキーを比較し、保全世代の CID を検査する。欠損を補う場合は書き込み用の別資格情報を用意し、承認後に private な復元先に対して `rclone copy --immutable /path/to/generation/s3 recovery:bucket` を行い、`rclone check --one-way` で照合する。復旧先で期待するキーが取得できることを確認してから PDS の設定を切り替える。
4. **鍵・env**。旧世代は `sunaba-io/env/` と `sunaba-network/env/`、新世代は `deployment/env/` と、存在する場合は `deployment/.env`。ファイル名と参照先を Compose と照合し、権限を 0600 にして同じ DID の鍵を戻す。PLC の公開履歴はファイル復元と独立して照合する。

### 旧イメージと Compose の復旧順

以下は復旧用で、リハーサルでは tar manifest の確認までを実施する。保存されたコンテナのサービス名とイメージ ID から各 project の override を作る。退避済みのデータを復旧先に置き、外部ネットワークとルートの切替手順は [deployment.md](deployment.md) に従う。

```bash
cd "$generation"
sha256sum --quiet -c SHA256SUMS
docker image load -i images.tar
for project in sunaba-io sunaba-network; do
  jq --arg project "$project" '
    {services: (map(select(.name | startswith("/" + $project + "-")))
      | map({key: .service, value: {image: .id, pull_policy: "never"}})
      | from_entries)}
  ' images.json > "$restore_root/$project/images.override.json"
  cd "$restore_root/$project"
  docker compose -p "$project" -f compose.yaml -f images.override.json config --quiet
  cd "$generation"
done
# 空 DB の復元と PDS の bind 切替の後、承認したサービス名を指定して順次起動
cd "$restore_root/sunaba-network"
docker compose -p sunaba-network -f compose.yaml -f images.override.json up -d --no-build --pull never database
# DB 復元後に他のサービスを同じオプションで指定する
cd "$restore_root/sunaba-io"
docker compose -p sunaba-io -f compose.yaml -f images.override.json up -d --no-build --pull never pds
```

旧 bigsky と bsky の data は `legacy-network-data.tar`。旧 repos の控えは Git status、差分、stash 一覧。作成済みイメージの復旧には保存済みの ID を使う。

## 同じディスクのリスク

バックアップと本番データが同じファイルシステムにあるため、物理障害・ホスト侵害・ディスク枯渇で双方を失い得る。候補は suwako 上の専用ディスクへの世代コピーと、その後に別障害ドメインで blob を保管する案。現時点の持ち出し制約の下では、鍵・env と本番データは suwako に保管する。別ホストへの保管は対象データと鍵の扱いについてオーナー判断を得てから設計する。
