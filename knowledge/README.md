# 共享知识与技能入口

[首次使用与中文分类总目录](./知识库/README.md) · [技能总目录](../skills/README.md) · [共享规则](../AGENTS.md)

机器检索读[index.json](./index.json)：id、title、summary、category、domain、role、path、authority、status、updated。库内path相对 ~/.agents；external:// 通过本机配置的 roots.<name> 解析。

新增或修改资料后，从任意工作目录执行：

```powershell
node "$env:USERPROFILE/.agents/knowledge/tools/gen-readme.mjs"
node "$env:USERPROFILE/.agents/knowledge/tools/check.mjs"
```

共 73 条资料、47 个共享技能。项目原文仍留项目，不会被 external 指针带入共享备份。
