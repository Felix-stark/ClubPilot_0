# ClubPilot — 社团活动 AI 策划助手（MVP）

面向高校学生社团活动组织者的辅助系统：把校园管理规定转成结构化规则，对活动方案做自动校验，发现问题后给出修改建议，并保留每条结论的来源出处。数据全部保存在浏览器 IndexedDB，无后端、无构建工具。

## 功能

| 模块 | 说明 |
| --- | --- |
| 社团空间 | 新建/切换/删除社团，各社团数据相互独立 |
| 资料导入 | PDF（按页分块）、Word .docx（按段落分块）、txt/md（按段落分块） |
| 关键词检索 | 中文分词（单字+双字 gram）+ 倒排索引，返回带文件名/页码/段号的片段 |
| 规则库 | JSON 规则手动增删改，附带 10 条示例规则；确定性校验在本地完成 |
| 生成—校验—修正 | 填需求 → 检索片段 →（确认后）模型生成方案 JSON → 本地规则校验 → 按问题清单修订 → 循环至通过 |
| 导出 | 策划书 / 预算表（CSV）/ 风险清单 / 审批要点核对表，Markdown 与可打印 HTML |

## 本地运行

**需要本地服务器**（ES Modules 与 fetch 不支持 `file://` 直开）：

```bash
cd docs
python -m http.server 8080
# 浏览器打开 http://localhost:8080
```

或使用 Node：`npx serve docs`。

## 使用流程

1. **管理社团**：先新建至少一个社团
2. **设置页**：填写 OpenAI 兼容接口地址、模型名、API Key（仅存本机 IndexedDB，Key 不回显）
3. **资料导入**：导入校园管理规定 / 活动指南
4. **生成方案**：填写需求表单 → 系统检索相关片段 → 弹出「确认发送给模型的内容」→ 确认发送
5. 校验报告展示每个问题（规则编号、严重度、冲突内容、依据出处、修改建议）；点「按问题修订」让模型修正并自动复检
6. **导出材料**：策划书、预算表 CSV、风险清单、核对表

## 安全说明

- API Key 只写入浏览器 IndexedDB，不进入任何代码文件
- 每次模型调用前界面展示将发送的完整文本，提醒删除敏感信息（真实姓名、手机号等）
- 模型调用失败不丢失已填表单（草稿自动保存）
- 设置页提供「清除本地数据」一键清空

## 部署到 GitHub Pages

1. 仓库 Settings → Pages → Source 选「Deploy from a branch」，Branch 选 `master`、Folder 选 `docs/`，Save
2. 或用 Actions：`.github/workflows/pages.yml`（如启用）自动部署
3. 访问 `https://<用户名>.github.io/<仓库名>/`

## 目录结构

```
docs/
├── index.html            入口页
├── css/style.css        样式（移动端优先，含打印样式）
├── js/
│   ├── app.js           路由与视图注册（社团管理/设置已内联，其余视图分模块）
│   ├── storage.js       IndexedDB 数据层（clubs/settings/documents/drafts）
│   ├── parser.js        PDF/Word/txt 解析与分块
│   ├── retrieval.js     分词与倒排检索
│   ├── rules.js         规则 CRUD + 校验引擎（max/min/required/timeRange/custom）
│   ├── llm.js           OpenAI 兼容调用 + JSON 容错解析
│   ├── workflow.js      生成—校验—修正闭环编排
│   └── exporter.js      Markdown/HTML/CSV 导出
├── vendor/              pdf.js、mammoth（本地化，离线可用）
└── data/sample-rules.json  10 条示例规则
```

## 已知限制（MVP 范围外）

- 检索为关键词倒排，未做向量检索
- `custom` 类型规则预留，未接入语义校验
- 单次只导入一个文件
