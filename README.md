# 构件材料交班台

值班员可以按来源归档构件作业证据，检查本班哪些构件已齐备，哪些仍须补件、解开冲突或人工复核。自带登记和全部样例均为合成数据。系统在本机运行，不能用于判断真实工程是否安全。

```sh
npm ci
npm test
npm run build
npm run acceptance
npm start
```

服务监听本机 4170，可用 `--port`、`--registry`、`--archive` 指定端口、登记和归档目录。下列请求沿用服务默认地址。

```sh
curl --data-binary @fixtures/field.csv -H 'Content-Type: text/csv' http://127.0.0.1:4170/imports/field
curl --data-binary @fixtures/desk.csv -H 'Content-Type: text/csv' http://127.0.0.1:4170/imports/desk
curl http://127.0.0.1:4170/shifts/day
curl http://127.0.0.1:4170/shifts/day/desk
curl -X POST http://127.0.0.1:4170/shifts/day/rounds
curl -X POST 'http://127.0.0.1:4170/shifts/day/rounds?sources=field,desk'
npm run inspect -- --source field --file fixtures/field.csv --widths 1,127,4096
```

## 读交班结果和原文

输入是带标题行的 UTF-8 CSV，以 CRLF 分隔记录。引号里的字段允许逗号、CRLF 以及用两个引号转义的引号。原文坐标是从零起算的半开字节区间。字段与角色按登记匹配，符合格式但未获权限的记录可查拒绝原因。格式错误使整包进入隔离，已扫描部分只供追查。相同来源与摘要的再次上传返回原登记。

以 POST 返回的来源和 digest 请求 `/imports/{source}/{digest}/rows`。可用 `after` 与 `limit` 续查，再从 `/imports/{source}/{digest}/raw/{index}` 取得该条原始字节。传入 `start` 和 `end` 可检查预期边界。`/verify` 在归档原件完整、登记一致、不同分块复算索引一致时返回通过。

完整交班要求吊装登记、状态观察、对位检查、焊后复核各有一份符合登记的材料，时间严格递增。同一编号不同内容、同一工序多笔不同记录、人工暂扣或顺序错误均需进一步复核。`/desk` 按构件列处理任务，可用 `limit`、`after` 和 `status` 继续查询。

## 分批复核轮次

高峰时先到的材料往往只覆盖部分工序。对全量交班做整轮复核需要一次装载全部依据，容量不足时会直接退回，值班员看不到本轮待办。改用冻结轮次即可分批查核：

```sh
curl -X POST 'http://127.0.0.1:4170/shifts/day/rounds?sources=field,desk'
curl 'http://127.0.0.1:4170/shifts/day/rounds/{round}'
curl 'http://127.0.0.1:4170/shifts/day/rounds/{round}/desk?limit=20'
curl 'http://127.0.0.1:4170/shifts/day/rounds/{round}/desk?limit=20&after=A17&status=blocked'
```

- `POST .../rounds` 冻结一轮：扫描收件范围内的原件，把每条依据写入该轮独立的存储，并一次算出各构件结论与整轮总数。`sources` 为逗号分隔的来源编号；省略时取该交班作业段的全部来源。不属于该作业段的来源直接报错，不会混入本轮。
- `GET .../rounds/{round}` 返回本轮摘要：收件范围、原件数、依据数、隔离件数、构件总数与各状态计数，以及整轮完成数 `complete`。
- `GET .../rounds/{round}/desk` 是同一轮的分页视图。只有当前页的构件（最多 100 个）会被展开成具体证据与原件位置；`total`、`complete`、`statuses` 始终描述整轮，不随 `limit` 或 `after` 改变。同一工序的多笔材料完整列出，排序与文件到达先后无关。
- 已冻结的轮次不会因为后来收件、重放同一材料或隔离新包而改变。同编号不同内容只在包含它的轮次中显示为冲突；要看到新到的补件或冲突，另建一轮。每页返回的 `round` 即该轮编号，后续翻页沿用同一编号。
- 每轮依据数超过单轮上限时整轮拒绝（`round_budget`），不会返回截断的结果；失败建轮不会留下半成品目录。陈旧的原有 `/shifts/{id}` 整份复核仍保留，容量不足时照旧退回。

轮次数据存放在归档目录的 `rounds/` 下。审查 100,000 条材料时，待复核对象在内存中始终只保留单页构件，磁盘承担整轮依据；`npm test` 会在受限堆内存下跑一遍该规模夹具。
