#!/usr/bin/env bash
# 在服务器上运行（由 app-anki-pull.timer 每分钟触发一次）：
# GitHub 的 main 分支有新提交时，拉取 → 装依赖 → 跑测试 → 重启服务。
# 测试不过就退回原来的版本，线上不受影响。data/app.db 和 media/ 不在仓库里，不会被动到。
set -euo pipefail
main() {
  cd /opt/apps/anki
  git fetch -q origin main
  local old new
  old=$(git rev-parse HEAD)
  new=$(git rev-parse origin/main)
  [ "$old" = "$new" ] && exit 0
  # 这个提交之前部署失败过就不再反复重试，等下一个提交
  [ "$(cat .deploy-failed 2>/dev/null || true)" = "$new" ] && exit 0
  git reset -q --hard "$new"
  if npm ci --omit=dev --silent && node --test test/api.test.js >/tmp/anki-deploy-test.log 2>&1; then
    rm -f .deploy-failed
    sudo systemctl restart app-anki
    echo "已更新到 $(git log -1 --format='%h %s')"
  else
    echo "部署失败（依赖安装或测试没通过），退回 ${old:0:7}；测试输出见 /tmp/anki-deploy-test.log" >&2
    git reset -q --hard "$old"
    npm ci --omit=dev --silent || true
    echo "$new" > .deploy-failed
    exit 1
  fi
}
main "$@"; exit
