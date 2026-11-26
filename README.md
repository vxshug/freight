# 运费计算器

基于 Vue 3 + Ant Design Vue 与 Rust + Axum 的本地 Excel 预览/运费计算系统。前端在浏览器本地读取 Excel 工作簿并逐表展示所有行列，文件不会上传到服务器，也不要求固定表头或运费规则格式。运费计算支持识别云途、鼎力通和澜钧报价表，也会尝试识别其他工作簿首表中的常见运费列。

## 启动

```sh
cd frontend
npm install
cd ..
cargo run -- --data-dir ./data
```

`cargo run` / `cargo build` 会自动在 `frontend/` 中执行 `npm run build`，然后将最新的前端文件嵌入 Rust 程序；首次使用前需安装 Node.js、npm 并运行一次 `npm install`。

打开 <http://localhost:8888>。`--data-dir ./data` 指定规则集的持久化目录；首次启动时会自动创建目录，规则保存在其中的 `rules.json`，服务重启后会自动加载。省略该参数时，规则只保存在进程内存中。也可以直接运行 `cargo run` 使用默认的内存模式。界面分为“获取规则并计算”（`/`）和“管理规则集”（`/upload-rules`）两个页面：管理页解析 Excel 并通过 PUT 保存规则；计算页通过 GET 加载服务端现有规则，计算后在弹窗中展示该目的地所有可达服务报价，支持按运费或预估总价升降序切换（默认总价升序）。开发前端时，另开终端运行 `cargo run -- --data-dir ./data` 和 `cd frontend && npm run dev`；Vite 会将 `/api` 请求代理到后端。修改前端源码后，下一次 Cargo 构建会自动重新生成前端资源。

## Excel 预览与计算

选择 `.xls` 或 `.xlsx` 工作簿后，可以切换工作表预览每张表的内容；预览不校验或要求特定表头格式。原始工作簿和单元格内容只在浏览器中解析、预览，不会上传。解析得到的规范化计算规则会通过 `PUT /api/rules/{id}` 发送到服务端；启动时指定 `--data-dir <目录>` 后，规则将持久化到该目录的 `rules.json`，否则仅保存在进程内存中并在重启后清空。

识别到云途、鼎力通或澜钧报价表时，计算器会提取产品工作表中的目的地、分区/派送区域、重量区间、每公斤运费、挂号费或处理费，以及表中注明的重量规则。若分区表包含邮编前缀规则，计算器会根据邮编自动匹配分区：例如澳大利亚“2、3开头”，以及美国按 ZIP 首位数字标注的 USW/USM/USE 区间；其余没有邮编映射的分区仍可手动选择。选择目的地后，计算器会汇总该地区所有匹配的可达服务，不需要先选择产品；输入实际重量及可选包裹尺寸后，可同时比较各服务报价。报价表明确列出保险费率时才会自动计算保价费；其他保险说明会原样标记。重量规则说明和各档费率也会展示。

统一估算逻辑为：先按各服务的实重/体积重、分泡规则、最低计费重及进位制算出计费重量，再按报价模型计算运费：公斤价档使用“计费重量 × 当前档单价”；首重/续重档使用“首重费 + ceil((计费重量 − 首重) ÷ 进位单位) × 进位单位 × 续重单价”。合计为运费加报价表中的票/件费用及可按明确费率计算的保价费。偏远、地址、尺寸等需单独确认的附加费用不一定包含在估算中。

统一报价类型定义位于 `frontend/src/freight-types.ts`：`FreightProvider` 是包含 `key`、`name` 的接口（不是枚举），用于标记报价来源；`FreightService` 表示服务产品及来源，`FreightRateTier` 表示目的地/分区和重量档，`WeightCalculationRule` 表示计费重量规则，`FreightPricingModel` 区分公斤价档与首重/续重模型，`FreightCalculationInput` 和 `FreightQuote` 分别表示统一计算输入与结果。

其他格式的工作簿仍会尝试识别首个工作表中常见的“地区、首重、首费、续重、续费”列；识别失败不影响工作簿预览。

## 服务

- `GET /api/health` — 后端健康检查。
- `GET /api/rules` — 列出内存中的计算规则集。
- `GET /api/rules/{id}` — 获取指定规则集。
- `PUT /api/rules/{id}` — 新建或覆盖指定规则集；上传同名 Excel 时使用同一 id 覆盖。
- `DELETE /api/rules/{id}` — 删除指定规则集。
- `POST /api/feie/quote` — 服务端代理飞蛾 `GetClientPriceOnce` 实时报价接口；前端仅发送目的国家代码和重量，不接触飞蛾登录凭据。
- 指定 `--data-dir <目录>` 后，规则集会以 JSON 格式保存在该目录的 `rules.json` 中，并在服务启动时载入；不指定时使用进程内存存储。原始 Excel 与全表预览数据不会发送到服务端。

## 飞蛾实时询价

计算页的“飞蛾物流实时询价”区域通过服务端调用飞蛾接口。接口契约来自[达因科技对接文档](https://s.apifox.cn/apidoc/docs-site/3436758/api-398128252)：后端先向 `https://business.logistic.mobi/api/Client/PostLoginAsync` 登录取得 Bearer token，再将唯一 `requestKey` 和询价数据 POST 到 `https://calcquery.logistic.mobi/api/Calculate/GetClientPriceOnce`。每次询价都会生成新的 UUID；飞蛾账号密码只从后端环境变量读取，不会发送给浏览器。

启动服务前设置飞蛾账号和密码；`FEIE_BRANCH_ID` 为可选项，留空时登录 URL 不附加该参数，body 按文档示例发送 `branchId: 0`：

```sh
export FEIE_USER_CODE='你的飞蛾账号'
export FEIE_USER_PWD='你的飞蛾密码'
export FEIE_BRANCH_ID='64' # 可选；按飞蛾账号实际分支填写
export FEIE_LOGIN_TYPE='1' # 可选，默认 1
cargo run
```

前端输入飞蛾接口使用的目的国家代码（例如 `US`）和重量后即可查询。请求中的 `goodsType` 固定为 `1`（包裹），`typeAndServices` 与 `boxWeightSizes` 当前传空数组，因此本次询价只按重量进行；需查询含箱型尺寸或额外服务的价格时，需先依据飞蛾提供的字段规范扩展请求。飞蛾未配置或凭据无效时，页面会显示服务端返回的错误，不影响现有本地规则计算。
