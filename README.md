# Anki 网页版（意大利语单词四技能）

线上地址：https://anki.liyucheng.me  
iPhone：用 Safari 打开 → 分享 → 添加到主屏幕。

## 结构

- `server.js`：Node 后端（无框架，SQLite 用 Node 自带的 `node:sqlite`，调度用 `ts-fsrs`）
- `public/`：前端（原生 JS，单页）
- `data/notes.json`：从桌面版 Anki 导出的 5592 个意大利语单词
- `media/`：音频和图片（不进 git，约 180MB）
- `tools/export_anki.py`：从本机 Anki 重新导出数据（只读，不改 Anki）
- `test/api.test.js`：接口测试，`npm test`

## 本地运行

```
npm install
node server.js        # http://127.0.0.1:4520
```

## 更新线上（自动）

推送到 GitHub 的 `main` 分支后，服务器会在 1 分钟内自动更新：`app-anki-pull.timer` 每分钟运行 `deploy/pull.sh`，
有新提交就拉取、装依赖、跑测试、重启 `app-anki`；测试不过会自动退回原版本。

服务器 `reader-server`，目录 `/opt/apps/anki`，端口 4520，用户数据在 `data/app.db`（不在仓库里）。

```
ssh reader-server 'journalctl -u app-anki-pull -n 20 --no-pager'   # 查看最近的自动部署记录
```

音频和图片太大没进仓库。在 Anki 里新增了单词后，重新导出并把 `media/` 传上去，再提交 `data/notes.json`：

```
python -X utf8 tools/export_anki.py
tar -cf - media | ssh reader-server 'tar -xf - -C /opt/apps/anki'
```

进度按单词在 Anki 里的笔记 ID 保存，所以修改已有单词的内容不会影响任何人的进度。

## 忘记密码

```
ssh reader-server 'cd /opt/apps/anki && node server.js --reset-password <用户名> <新密码>'
```
