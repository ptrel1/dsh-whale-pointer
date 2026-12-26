# 操作预览服务（未实现 · 占位）

计划：`127.0.0.1:5018`

| 路由 | 内容 |
|---|---|
| `GET /` | 预览页：实时画面 + 鱼坐标 + 最近动作 |
| `GET /stream` | MJPEG 流（~5 fps） |
| `GET /state` | `{"cursor":{x,y},"actions":[...]}` |

- 截屏：`org.kde.KWin.ScreenShot2.CaptureScreen`（D-Bus + pipe，内存 BGRA → JPEG，不落盘）
- 动作日志：`ai-mouse` / 坐标变化 → `/tmp/whale-cursor-actions.jsonl`
- 端口 5018 空闲（5010-5017 已占）
