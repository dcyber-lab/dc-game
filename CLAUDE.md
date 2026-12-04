# 给 Claude 的项目约定

## 交付流程

仓库所有者的要求（2026-12-04，原话：“以后默认开pr ，自己合”）：

- 一项工作做完并推送到开发分支后，默认直接开一个指向 `main` 的 PR，并由 Claude 自己合并，不必先问。

下面两条是 Claude 对这条要求的理解，不是原话：

- 合并前等 PR 上的“测试与构建”检查（`.github/workflows/pages.yml`）通过；检查不过就先修好再合。
- 用合并提交（merge commit）合并，和 PR #1 的做法一致。合并到 `main` 会自动触发 GitHub Pages 发布。
