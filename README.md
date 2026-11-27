# 违规记录助手

群成员在违规通知所在的同一条文本消息内 @「违规记录助手」。服务通过飞书官方 SDK 长连接收消息，在 MySQL 保存违规，引用原消息回复 `已入库 #编号`，并同步到飞书多维表格。程序可先在电脑上试跑，正式使用时放在能同时访问飞书和 MySQL 的常驻机器上。 [飞书 Node.js SDK](https://github.com/larksuite/node-sdk/blob/main/README.zh.md)

## 1. 安装项目

安装 Node.js 22.13 或以上。解压后在包含 `package.json` 的目录打开 PowerShell。

```powershell
npm.cmd ci
Copy-Item .env.example .env
npm.cmd test
```

Linux 或 macOS 可将 `npm.cmd` 换成 `npm`，用 `cp .env.example .env` 复制配置。凭证填写在本机 `.env` 文件中。数据库密码含 `#` 时用引号包住整个值，避免被解释为注释。

## 2. 配置飞书应用和测试群

1. 在飞书开放平台打开已创建的「违规记录助手」，启用机器人能力，申请下列**应用身份**权限，并发布版本。

   | 权限 | 用途 |
   |---|---|
   | `im:message.group_at_msg:readonly` | 接收群聊中 @机器人的消息 |
   | `im:message:send_as_bot` | 引用原消息回复 |
   | `base:record:retrieve` | 按数据库编号查找台账记录 |
   | `base:record:create` | 新增台账记录 |
   | `base:record:update` | 更新已存在的台账记录 |

   [机器人消息权限](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/guide/faq) · [检索记录权限](https://aily.feishu.cn/hc/1u7kleqg_aeakvjc0) · [多维表格记录权限](https://aily.feishu.cn/hc/1u7kleqg_uv8vbhxz)

2. 在 `.env` 填写 `FEISHU_APP_ID` 和 `FEISHU_APP_SECRET`，启动 `npm.cmd run discover`。该模式只显示实际 @ 机器人所在的群 ID。
3. 保持进程运行，在应用的 **事件与回调 → 事件配置** 选择 **使用长连接接收事件**，添加 **接收消息** `im.message.receive_v1`，然后发布变更。将机器人加入测试群。 [飞书长连接配置](https://open.feishu.cn/document/ukTMukTMukTM/uYDNxYjL2QTM24iN0EjN/event-subscription-configure-)
4. 在测试群发一条文本消息并 @机器人。终端出现 `chat_discovered` 后，把 `chatId` 写入 `.env` 的 `FEISHU_ALLOWED_CHAT_IDS`。多个群用逗号分隔。按 `Ctrl+C` 结束发现进程，再启动正式服务。

## 3. 配置多维表格

新建一个独立的多维表格文档，在其中建「违规记录」数据表。将首列命名为 `数据库记录 ID`，并按以下名称创建其他**文本**字段。数字编号也使用文本字段，这样可以保留 MySQL 大整数的完整值。

| 字段 | 字段 | 字段 |
|---|---|---|
| 数据库记录 ID | 媒体 ID | 媒体名称 |
| 商家 ID | 商家名称 | 联盟 |
| 站点 | 违规类型 | 违规日期 |
| 违规详情 | 处理要求 | 入库时间 |
| 来源消息 ID | | |

应用的多维表格权限生效后，在文档右上角 **… → 更多 → 添加文档应用** 里加入「违规记录助手」，给应用配置记录查询和写入所需的文档权限。同事可使用台账的只读访问链接。 [多维表格文档授权](https://open.feishu.cn/document/docs/bitable-v1/faq?lang=zh-CN)

从打开该数据表后的 URL 取 `/base/` 后的值填写 `FEISHU_BASE_APP_TOKEN`，把 `table=` 后的值填写 `FEISHU_BASE_TABLE_ID`。 [定位表格和数据表 ID](https://aily.feishu.cn/hc/1u7kleqg_aeakvjc0)

## 4. 迁移 MySQL 并启动

在 `.env` 填写与 DBX 中连接对应的 `DB_HOST`、`DB_PORT`、`DB_DATABASE`、`DB_USER`、`DB_PASSWORD`。默认数据库为 `yg_ht_test`。如环境使用带 CA 校验的 MySQL TLS，填写 `DB_TLS_CA_FILE`。

先用有 `ALTER` 权限的数据库账号运行迁移。迁移在已有的 `cnpscy_oi_dtc_publisher_violations` 表中补齐缺少的来源和通知字段，以及用来防止重复入库的来源消息唯一索引。迁移可以重复运行。

```powershell
npm.cmd run migrate
```

将 `.env` 切回运行账号。这个账号需要对违规表具有 `SELECT`、`INSERT`、`UPDATE`，并能读取 `cnpscy_advert` 的 `advert_id`、`advert_name`。媒体名称默认从 `cnpscy_user` 的 `user_id`、`user_name` 读取。设置 `DB_PUBLISHER_SOURCE=rankings` 后，使用 `cnpscy_oi_dtc_publisher_rankings` 中同一媒体编号的最新记录，账号需要读取该表的 `id`、`publisher_id`、`publisher_name`。

```powershell
npm.cmd run check
npm.cmd start
```

`checks_passed` 表示数据库结构、机器人身份和台账检索接口已通过检查。`feishu_connected` 表示长连接就绪。用一条实际通知验证群回执和台账写入，再扩大到正式群。

## 5. 测试通知和编号规则

将以下正文发到测试群，并在同一条消息末尾用飞书选择器 @机器人。

```text
媒体违规通知
商家：Example WordPress Plugins - Forms & Tables
ID：10001
联盟：Impact
违规媒体：sample_media
违规媒体ID：20001
站点：30001
Brand bidding违规，辛苦暂停这个媒体的链接，并让媒体下架广告。
```

默认将通知中的媒体和商家编号视为候选内部 ID，并核对数据库中的名称。名称以数据库快照入库。若通知中的编号来自 Impact 等联盟，可复制 `id-mapping.example.json` 为 `id-mapping.json`，设置 `ID_MAPPING_FILE=id-mapping.json`。在 `publishers` 和 `merchants` 中用外部编号作键，内部编号作值。映射前请确认对应关系。通知可以指定 `违规日期：YYYY-MM-DD`。未填写时，使用飞书消息发送时间对应的香港日期。

成功时，依次可查看到 `report_committed`、`reply_sent` 和 `base_synced` 日志。新记录用 MySQL 当前最大 ID 加 1 分配编号。MySQL 和飞书台账用原消息 ID 去重，`feishu_record_id` 保存飞书台账的行 ID。不同的群消息有各自的消息 ID，同一内容重新发送会生成另一条记录。

## 6. 查看和恢复任务

消息先保存到项目目录下的 `.data/violation-jobs.sqlite`，随后写入 MySQL。群回执和表格同步分别重试。`已入库` 以 MySQL 事务提交为准，台账短暂不可用时由后台任务补发。请保留 `.data` 目录，以便服务重启后继续处理待办。迁移服务时，先停掉旧进程，再迁移该目录并启动新进程。

```powershell
npm.cmd run jobs
npm.cmd run retry -- 任务ID
```

`jobs` 显示待处理和失败任务。修复权限或网络后，可以用 `retry` 重排失败的入库或同步任务。回复任务超过安全重试时间时会停在失败状态。先查看群里是否已有回执，确认没有后，再运行 `npm.cmd run retry -- 任务ID --reply-confirmed-missing`。

常见情况包括 `ER_BAD_FIELD_ERROR` 表示迁移字段缺失，`FEISHU_BASE_SEARCH_...` 表示应核对表格 ID、字段名称和应用文档权限，`FEISHU_BASE_DUPLICATE_ROW` 表示同一数据库编号已关联多行，应先在台账中核对重复记录。日志只输出任务和错误代码，不打印应用密钥、数据库密码或通知正文。
