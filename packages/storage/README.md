# @ai-os/storage

对象存储包（占位）。

## 规划范围

- 运行时无关的对象存储接口（上传、下载、删除、元数据、受控访问/短期凭证）。
- Cloudflare R2 为轻量核心主对象存储（文件/附件）；D1 只存文件元数据、引用与权限。
- 增强节点通过主系统签发的任务级短期上传/下载凭证或受控代理协作，不持有长期 R2/Cloudflare 密钥；大文件不进入任务消息。
- 向量仅按需归 Vectorize/pgvector；KV 只作可选可丢弃缓存；本包不负责数据库元数据或向量存储。

## 当前状态

V0.1 仅保留包骨架与构建/类型检查配置，**未实现任何运行时功能**。存储边界与一致性方案见 [`docs/architecture/cloudflare-only.md`](../../docs/architecture/cloudflare-only.md)、[`docs/architecture/enhancement-nodes.md`](../../docs/architecture/enhancement-nodes.md) 与 [`docs/database/README.md`](../../docs/database/README.md)。
