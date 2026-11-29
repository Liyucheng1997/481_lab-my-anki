#!/usr/bin/env bash
# 在服务器上运行，由 GitHub Actions（.github/workflows/deploy.yml）在推送到 main 时通过 SSH 触发：
# 拉取最新提交 → 装依赖 → 跑测试 → 重启服务。
# 测试不过就退回原来的版本，线上不受影响。data/app.db 和 media/ 不在仓库里，不会被动到。
set -euo pipefail
main() {
  cd /opt/apps/anki
  git fetch -q origin main
  local old new
  old=$(git rev-parse HEAD)
  new=$(git rev-parse origin/main)
  if [ "$old" = "$new" ]; then
    echo "已经是最新版本 ${old:0:7}"
    exit 0
  fi
  git reset -q --hard "$new"
  if npm ci --omit=dev --silent && node --test test/api.test.js >/tmp/anki-deploy-test.log 2>&1; then
    sudo systemctl restart app-anki
    sleep 2
    systemctl is-active --quiet app-anki
    echo "已更新到 $(git log -1 --format='%h %s')"
  else
    echo "部署失败（依赖安装或测试没通过），退回 ${old:0:7}" >&2
    tail -n 40 /tmp/anki-deploy-test.log >&2 || true
    git reset -q --hard "$old"
    npm ci --omit=dev --silent || true
    exit 1
  fi
}
main "$@"; exit
