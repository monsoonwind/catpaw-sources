# CatPaw 单文件视频源仓库

本仓库仅存放可按需导入的单文件 JS 视频源与索引清单 `index.json`，不包含本地调试工具或运行时数据。

## 文件说明

- `*.js`：单文件 ESM 视频源脚本（导出 `{ meta, api }`）。
- `index.json`：源索引清单，格式与 `CatPawOpen` 源仓库保持一致：

```json
[
  {
    "key": "example",
    "type": 3,
    "name": "示例源",
    "filename": "示例源.js",
    "revision": "0123456789abcdef"
  }
]
```

其中 `revision` 为源文件 UTF-8 内容的 SHA-256 哈希前 16 位。

## 外部猫源整包导入（`index.js.md5`）

本仓库通过 GitHub Actions 自动将根目录 `*.js` 打包发布到 **`dist` 分支**，供 CatPawPlay / CatPawOpen 等面板的「外部猫源」直接使用：

```text
https://raw.githubusercontent.com/monsoonwind/catpaw-sources/dist/index.js.md5
```

- `main` 分支只保留单文件 `*.js`、`index.json` 与极简构建脚本（`build/` + `.github/workflows/build-dist.yml`）；
- 每次推送 `.js` 变动到 `main`，Actions 会自动构建并更新 `dist` 分支的 `index.js`、`index.js.md5`、`index.config.js`、`index.config.js.md5` 和 `index.json`。

## 使用方式

- 可直接通过客户端的「本地 JS / 远程 JS」导入单个 `.js` 文件，或使用对应 GitHub Raw 链接：
  `https://raw.githubusercontent.com/<用户名>/<仓库名>/main/<文件名>`
- 每次新增、修改或删除 `.js` 源后，在本地工作区根目录运行 `npm run index:sources` 重新生成 `index.json`，再提交并推送本仓库。

## 免责声明

本仓库仅用于技术学习与接口交流，不托管任何影视内容。

使用者应遵守适用法律、第三方服务条款及版权要求，在获得必要授权的前提下使用。

第三方代码的署名与许可要求仍然适用。如涉及权益问题，请通过 Issue 提供具体文件与说明以便及时核查处理。
