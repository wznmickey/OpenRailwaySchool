# OpenRailwaySchool · 上海高校铁路

把 [Minhang University Railway](https://github.com/wznmickey/Minhang_University_Railway) 扩展为覆盖上海高校的虚构铁路「上海高校铁路」（SUR），并画在 OpenStreetMap 真实地图上。真实的上海地铁一并载入，可以和虚构线路一起筛选、绑定。

**路线图**（详见文末[路线图](#路线图)）：

| # | 方向 | 要点 |
|---|---|---|
| 1 | [线路分类与校际线路](#1-线路分类与校际线路) | 校内 / 跨校区 / 校际 / 市域分类，校际线路服务多所学校 |
| 2 | [更多高校和高中](#2-更多高校和高中) | 学校类型、新增学校模板与向导 |
| 3 | [上海以外的学校](#3-上海以外的学校) | 多区域，各城市真实地铁底层 |
| 4 | [显示样式](#4-显示样式高反差描边等只渲染不写入配置文件) | 高反差、描边、色盲友好；只渲染，不入配置文件 |
| 5 | [运行时间、车次与换乘搜索](#5-运行时间车次与换乘搜索) | 时刻表、车次、最短时间换乘、预估时间 |
| 6 | [实时运营浏览](#6-网页实时浏览虚拟线路的运营情况) | 浏览器里模拟列车运行，带时间轴 |
| 7 | [抽象拓扑图](#7-抽象拓扑图无地图底图) | 无底图的八向线路图，导出 SVG/PNG |
| 8 | [虚拟站台实体化](#8-虚拟站台实体化) | 站台、股道、上下行；同台、节点、通道换乘；西班牙式站台 |
| — | [其他待办](#其他待办) | 校正 40 个估算坐标；确定数据许可证 |

项目拆成同一仓库的两个分支：

| 分支 | 内容 | 谁来改 |
|---|---|---|
| **`main`**（主体框架） | Rust 后端、网页编辑器、数据格式与校验；`base/` 层：区域设置 + 真实上海地铁（从 OSM 生成） | 框架维护者 |
| **`community`**（社区共创，以 git submodule 挂在 `main` 的 `community/`） | 学校、虚构线路、车站、车型 | 所有人，向 `community` 分支提 PR |

```sh
git clone --recursive https://github.com/wznmickey/OpenRailwaySchool.git   # 或 clone 后 git submodule update --init
cd OpenRailwaySchool
nix-shell -p gcc --run "cargo build --release"   # NixOS 需要 C 链接器；其他系统直接 cargo build --release
./target/release/railway serve           # http://127.0.0.1:8080
./target/release/railway check           # 校验两层数据的引用、编号等（CI 同款）
```

## 数据分层

`railway.toml` 列出数据层。每层目录结构相同，加载时合并；同一个 id 只能出现在一层：

```text
railway.toml                 项目清单（标题、默认区域、数据层）
base/                        主体框架（只读）
  regions/shanghai.toml      地图中心、bbox、OSM 数据来源
  networks/shmetro.toml      上海地铁
  lines/shmetro/*.toml       21 条线路：1–18 号线、浦江线、磁浮、在建 23 号线（闵行段）
  stations/shmetro/*.toml    417 个车站
community/                   社区共创（community 分支，可写，新建内容默认写到这里）
  networks/sur.toml          上海高校铁路：编号格式 U{org}-{n}（如 UJ-1）
  orgs/sjtu.toml (J), orgs/ecnu.toml (H)
  train-types/*.toml
  stations/<目录>/<标识>.toml  例如 sjtu-minhang/xiayuan，minhang/dongchuanlu
  lines/sur/<标识>.toml       例如 uj-1.toml（UJ-1线）
```

- 编辑器里，主体框架的实体是只读的：保存会被后端拒绝，预览照常可用。社区成员可以「在此新建虚拟站台」，绑定到真实车站。
- 维护者修改 base 时使用 `railway --write-all serve`。
- 只想做只读展示时用 `serve --read-only`。这种模式下访问者仍可编辑，并下载生成好的文件去提 PR。

## 线路编号

线路编号形如 **`UJ-1`**，线路名为「UJ-1线」，文件为 `lines/sur/uj-1.toml`。`community/networks/sur.toml` 中的写法是 `number_format = "U{org}-{n}"`：

- `U`：固定前缀。
- `{org}`：学校代码，在 `orgs/*.toml` 的 `code` 里定义（交大 `J`，华师大 `H`；新学校自行申请一个未被占用的大写字母）。
- `{n}`：序号。同一学校内按线路规模（站数）从大到小分配，导入时 UJ-1 是交大最大的线路。之后新建的线路取该校下一个未用序号，编辑器会自动填写。已分配的编号不会因为线路变长变短而改变，避免大范围改名。

`railway check` 会检查编号是否符合格式、学校代码是否对得上、同一网络内是否重复。

现有编号与上游原图的对应关系写在每个线路文件的 `note` 里，例如 `UJ-3` 对应「上游原图：1号线（上海配色 sh1）」。

## 真实上海地铁与虚拟站台

- `tools/import_shmetro.py` 从 OSM（Overpass）读取地铁线路关系：
  - 合并上下行，把站序生成 `[[routes]]`；
  - 分支保留为 `branch-*`；
  - 大站车、直达车这类站点子集的交路会被去掉；
  - 每条线带 `[[bindings]] role = "track"` 指向 OSM 关系，网页据此画出真实走向。
- 23 号线在 OSM 中还没有线路关系，按在建车站手工给出闵行段（华宁路—吴泾），状态为 `under-construction`。
- **虚拟站台**：社区车站可以绑定真实车站实体：

  ```toml
  [[bindings]]
  target = "station:shmetro/dongchuanlu"
  name = "东川路"
  role = "platform"   # platform = 共站（虚拟站台）| transfer = 站外换乘
  ```

  地图上，虚拟站台画成真实车站中间的小圆点；真实车站的详情里会列出它的虚拟站台和经过的虚构线路。

- 「真实线网」页还能叠加 OSM 原始图层作对照（含有轨电车、机场捷运、在建线路）、国铁线路和 OpenRailwayMap 瓦片。数据 © OpenStreetMap contributors，ODbL。

重新生成真实地铁数据：

```sh
python3 tools/import_shmetro.py --out /tmp/shmetro.json      # 需要 pypinyin（仅新车站取拼音 id 时）
./target/release/railway --write-all import --layer base /tmp/shmetro.json
./target/release/railway osm-fetch                           # 刷新地图用的 OSM 几何缓存 cache/osm/
```

`tools/shmetro-map.json` 固定了「站名 → id」的映射，重新导入不会改动文件名。

## 数据格式

坐标一律为 **WGS-84**，与 OSM 一致；不是高德/百度使用的 GCJ-02/BD-09。

### 车站

```toml
name = { zh = "陈瑞球楼", en = "Chen Ruiqiu Building" }
org = "sjtu"                 # orgs/sjtu.toml
campus = "minhang"           # 该 org 的 [[campuses]].id
location = { lat = 31.0266449, lon = 121.4337809 }
location_source = "osm"      # osm | osm-approx | estimated | manual

[[platforms]]                # 站台（可选，字段可扩展）
id = "1"
length_m = 120
tracks = 2

[[transfers]]                # 与其他车站的换乘（写在任一方即可）
to = "sjtu-minhang/dongxiayuan"
kind = "virtual"             # virtual | in-station | walk

[[bindings]]                 # station:<id> 或 osm:node|way|relation/<id>
target = "station:shmetro/dongchuanlu"
role = "platform"
```

### 线路

```toml
name = { zh = "UJ-10线", en = "Line UJ-10" }
number = "UJ-10"
org = "sjtu"                 # 所属学校，决定编号里的学校代码
color = "#461D84"
mode = "metro"               # metro | light-rail | tram | monorail | maglev | suburban | intercity | …
status = "concept"           # concept | planned | under-construction | operating | suspended | closed
style = "dual"               # 可选：dashed | rail（国铁黑白）| dual（配合 secondary_color）
smooth = false               # 可选：默认画成穿过各站的平滑曲线，false 时各站之间画直线
train_type = "mur-a6"

[[routes]]                   # 交路/支线，可多个
id = "main"
loop = true
stops = [                    # 每站一行；插入一站 = diff 里多一行
  "sjtu-minhang/lizhengdaotushuguan",
  { station = "sjtu-minhang/sancan", code = "UJ-10-03" },  # 需要时写显式站码
]

[[segments]]                 # 区间走向（可选）：真实地图上的途经点
from = "sjtu-minhang/lizhengdaotushuguan"
to = "sjtu-minhang/xiquxueshengsushe"
via = [
  { lat = 31.0276, lon = 121.4291 },
]
```

站码：没写 `code` 时按网络的 `code_format` 现场计算，不写进文件，所以插站不会导致整条线的站码 diff。

走向：线路默认渲染成穿过每个车站和途经点的平滑曲线（centripetal Catmull–Rom 样条）。曲线经过车站本身，在车站处切线连续，急弯处也不会打圈。这只影响显示，文件里仍然只存车站和途经点。想让某一段弯得更多，就在该区间加途经点。绑定了 OSM 轨道的真实线路按实际走向绘制。线路面板里的「曲线」开关可以临时切回直线。

### 扩展

- **未知字段原样保留**：编辑器只改它认识的字段。也可以在页面「高级：直接编辑 JSON」里添加。
- 已经预留的方向：
  - 车型：`train-types/`；
  - 站台：`[[platforms]]`；
  - 运营时间：如 `service = { first = "06:00", last = "23:30", headway_min = 5 }`。
- 新的实体种类（如车次 `trains/`）在 `src/store.rs` 的 `KINDS` 里加一行即可。
- **新学校**：加 `orgs/<学校>.toml`（含 `code`）和对应的车站目录。
- **新城市**：加 `regions/<城市>.toml`（`bbox` + `[osm] area`），代码里没有写死上海。

## 为什么容易合并

1. 一个实体一个文件，文件路径就是 id。不同学校写不同目录，只有创建同一个文件才会冲突。
2. 列表元素一行一个（`stops`、`via`、`[[bindings]]` 块），git 能自动合并同一条线不同位置的插站。
3. 后端用 `toml_edit` **原地合并**（`src/tomlmerge.rs`）：
   - 没改的值逐字节保留，包括注释、数字写法和键顺序；
   - 数组元素按身份（`id` / `station` / `target` / `from+to`）匹配，不按下标匹配；
   - 不排序、不重排；
   - 写入前会回读校验。
4. 编辑器保存前展示逐行 diff。新建车站默认用随机后缀 id，多人同时新建也不会撞名。
5. 导入工具用固定映射（`tools/rmp-map.json`、`tools/shmetro-map.json`），重复导入 0 改动。
6. git 合并成功不代表引用正确，所以 `main` 和 `community` 两个分支的 CI 都会跑 `railway check`。

## 编辑器操作

| 操作 | 方法 |
|---|---|
| 移动车站 | 编辑模式选中车站，拖动蓝色手柄 |
| 新建车站 | 车站页「＋ 在地图上新建车站」→ 点地图。目录和学校默认取最近车站的 |
| 虚拟站台 | 选中真实车站 →「＋ 在此新建虚拟站台」；或在社区车站上「＋ 点选真实车站」 |
| 线路加站 | 选中线路 →「＋ 点选车站添加」→ 依次点击车站（▸ 设定插入位置，Esc 结束） |
| 区间走向 | 选中线路后点它的某个区间，再点加途经点；拖动调整；右键或双击删除。曲线会随途经点变化，线路表单里可关闭「平滑曲线」 |
| 新建线路 | 「＋ 新建线路」，选学校后自动给出下一个编号（如 `UJ-30`） |
| 保存/下载 | 「预览并保存…」先看 diff；「下载」得到按仓库路径组织的 zip（`community/...`） |

浏览器控制台里可以用 `railway.S.ents` 访问全部数据，方便写脚本。

## 命令

| 命令 | 说明 |
|---|---|
| `railway serve [--addr] [--read-only]` | 网页 + API |
| `railway check [--strict]` | 校验，有错误时以非零状态退出 |
| `railway import [--layer L] [--dry-run] FILE.json` | 用编辑器同款写入器批量写入 `{kind: {id: 实体}}` |
| `railway osm-fetch [--layer metro\|rail]` | 下载 OSM 几何到 `cache/` |
| `railway export-static --out dist` | 只读静态站点（GitHub Pages） |
| 全局参数 | `--project railway.toml`、`--cache cache`、`--write-all` |

HTTP API：

| 方法与路径 | 说明 |
|---|---|
| `GET /api/bundle` | 全部数据 |
| `GET /api/check` | 校验结果 |
| `GET /api/raw/<路径>` | 原始 TOML |
| `PUT /api/entity/<kind>/<id>[?dry_run=true]` | 写入实体 |
| `DELETE /api/entity/<kind>/<id>` | 删除实体 |
| `POST /api/export` | 打包下载 zip |
| `GET /api/osm/<region>/<metro\|rail>` | OSM 图层 |

## 在线编辑与提交 PR

部署出去的站点（GitHub Pages / Vercel / 自己的服务器）都可以直接编辑：

1. 切到「编辑」，修改线路或车站。
2. 点「预览 / 提交 PR…」，逐行 diff 会显示将要改动的内容。
3. 点「在 GitHub 提交 PR…」，每个文件对应一个按钮，会跳到 GitHub 自带的页面：

   | 文件 | 跳转 |
   |---|---|
   | 修改 | 新内容先复制到剪贴板，再打开编辑页，在编辑框里全选粘贴 |
   | 新建 | 打开新建页，文件名和内容都已填好 |
   | 删除 | 打开删除页 |
   | 多个文件 | 「下载 zip 并打开上传页」，把解压出的文件夹拖进去，一次提交 |

4. 在 GitHub 上提交时选「Propose changes」或「Create a new branch … and start a pull request」。没有写权限的人，GitHub 会自动 fork 后再开 PR。

整个过程不调用 GitHub API，不需要 token 或登录本站。按钮旁会显示「✓ 与 GitHub 一致」：网页上的文件与 `community` 分支的最新版相同才能放心粘贴；如果显示已被修改，先刷新页面再改。

几点实现说明：

- 静态站点没有后端，生成文件靠浏览器里的 WebAssembly（`wasm/`，与服务器用的是同一份 `src/tomlmerge.rs`），生成结果与 `railway serve` 写入的逐字节相同。
- 跳转的目标在 `railway.toml` 里配置，写在社区层上：`github = { repo = "wznmickey/OpenRailwaySchool", branch = "community" }`。

## 部署（在线访问）

三种方式共用同一个构建脚本 `scripts/build-site.sh`。它依次：

1. 确保社区数据在位；
2. 编译 `railway`；
3. 刷新 OSM 缓存（Overpass 不可用时跳过，真实线路退化为直线）；
4. 执行 `check` 和 `export-static`；
5. 编译浏览器编辑引擎（wasm32）。

结果是静态站点 `dist/`，可浏览，可编辑后提交 PR。NixOS 本地构建用 `nix-shell -p gcc lld`；仓库里的 `shell.nix` 已包含 lld。

### GitHub Pages

1. 仓库 Settings → Pages → Source 选 **GitHub Actions**。
2. Settings → Secrets and variables → Actions → Variables 中新增 `PAGES_ENABLED = true`。

之后由 `.github/workflows/site.yml` 自动发布，触发时机有：

- push 到 `main`；
- `community` 分支通过校验后，由该分支的工作流触发；
- 每天定时一次；
- 手动触发。

发布时总是使用 `community` 分支的最新提交。站点地址为 `https://wznmickey.github.io/OpenRailwaySchool/`。

### Vercel

在 vercel.com 导入本仓库即可，`vercel.json` 已配置：

- 构建命令：`scripts/build-site.sh`，会自动安装 Rust，社区数据缺失时自动 clone `community` 分支；
- 输出目录：`dist`。

### 自己的服务器

| 方式 | 命令 / 配置 |
|---|---|
| 静态站点（任何 Web 服务器） | `scripts/deploy-server.sh static user@host:/var/www/openrailwayschool`，nginx 配置见 `deploy/server/nginx.conf` 的 A 段 |
| 完整编辑器 + API | `scripts/deploy-server.sh app user@host:/srv/openrailwayschool`：在服务器上编译（服务器需要 cargo 和 C 编译器），以 systemd 运行（`deploy/server/railway.service`），nginx 反向代理（B 段） |
| GitHub Actions 自动推送 | Variables 设 `DEPLOY_TARGET = user@host:/var/www/openrailwayschool`；Secrets 设 `DEPLOY_SSH_KEY`（私钥）和 `DEPLOY_KNOWN_HOSTS`（`ssh-keyscan host` 的输出）。`site.yml` 每次构建后会 rsync 静态站点过去 |

静态站点不能写文件，修改通过「在 GitHub 提交 PR」或下载文件完成。需要直接写入服务器上的数据时，用「完整编辑器」方式；systemd 配置默认带 `--read-only`，这时服务器同样只提供预览、下载和 PR 跳转。

## 上游数据导入

`tools/import_rmp.py` 把上游 Rail Map Painter 导出的示意图转为社区数据：

1. 车站坐标来自 OSM 名称匹配，结果记在每个车站的 `location_source` 里：
   - `osm` 112 个；
   - `osm-approx` 25 个；
   - `estimated` 40 个，主要在医学院、瑞金医院、长宁校区，欢迎在编辑器里拖到正确位置。
2. 线路由 RMP 的边按颜色还原：
   - 拆出主线、支线和环线；
   - 虚拟换乘边变成 `[[transfers]]`。
3. 上游以虚线画的真实线路（5/15/3/9/13 号线区段，以及与 OSM 在建 23 号线一致的华宁路—吴泾虚线）由 base 层的真实地铁表示，不作为虚构线路导入。

## 路线图

已完成：

- 真实地图投影
- 主体框架与社区共创分层（`main` / `community` 分支）
- 上海地铁载入与虚拟站台
- `UJ-1` 式编号
- 保格式写入与 diff 预览
- 网页编辑后跳转 GitHub 提交 PR
- GitHub Pages / Vercel / 自建服务器部署
- 曲线走向

下面按大致顺序列出接下来的工作。标「待定」的地方需要先讨论再动手，欢迎在 issue 里提意见。

### 1. 线路分类与校际线路

- **目标**：区分校内线、同校跨校区线、跨学校的校际线、市域/通勤线，在侧栏按类别分组和筛选，地图上可按类别显示或隐藏。
- **数据**：线路增加 `category` 字段，取值如 `campus` / `intercampus` / `interschool` / `suburban`，`railway check` 校验取值。校际线路同时服务多所学校，所以增加 `orgs = [...]`（`org` 仍表示负责的学校）。
- **待定**：校际线路的编号。可以沿用发起学校的 `UJ-n`，也可以单独设一个前缀（如 `UX-n`）。
- **现有数据**：UJ-7 校际磁浮快线、UH-1（华师大—交大船建学院）等需要补上分类。

### 2. 更多高校和高中

- **目标**：让更多学校加入，包括复旦、同济、华理、上大等高校，以及交大附中、二附中等高中。
- **数据**：
  - `orgs/*.toml` 增加 `type = "university" | "high-school" | …`，学校代码继续全局唯一（1–3 个大写字母）；
  - 车站目录沿用 `<学校>-<校区>`；
  - 新学校的线路编号自动取 `U<代码>-<n>`。
- **配套**：
  - 写一份「新增学校」模板和检查清单（校区、代码、站点命名）；
  - 侧栏按学校类型分组；
  - 编辑器里的「新建学校」向导。
- **待定**：高中是否用单独的编号前缀或线路类别，以免和高校线路混在一起。

### 3. 上海以外的学校

- **目标**：支持其他城市（如苏州、杭州、北京），每个城市有自己的真实地铁底层。
- **数据**：
  - 新增 `regions/<城市>.toml`（`bbox`、`[osm] area`），代码里已不写死上海；
  - 把 `tools/import_shmetro.py` 泛化为按区域导入的 `import_metro.py --region <城市>`，生成 `base/networks/<城市>-metro.toml` 和对应的线路、车站。
- **界面**：顶部切换区域，线路列表、筛选和 OSM 图层按当前区域加载；跨城市的线路（如沪苏）先作为特例处理。
- **待定**：编号是否需要区域前缀；社区数据是否按城市拆成多个分支或多个层。

### 4. 显示样式：高反差、描边等（只渲染，不写入配置文件）

- **目标**：在浅色或花哨的底图上线路依然清楚，并照顾色觉差异的用户。
- **功能**：
  - 高反差模式；
  - 线路描边（白色或黑色衬底的 casing）；
  - 线宽缩放；
  - 站名描边和底色；
  - 色盲友好的配色替换；
  - 底图淡化或深色；
  - 换乘站样式（胶囊、同心圆）；
  - 按状态区分样式（规划、在建）。
- **原则**：这些都是浏览者自己的显示偏好，保存在浏览器（localStorage）或链接参数里，不进入任何配置文件，也不产生 diff。线路颜色仍以数据里的 `color` 为准。

### 5. 运行时间、车次与换乘搜索

- **数据**：
  - 车型（`train-types/`）补充加速度、最高速度、停站时间；
  - 线路补充 `service = { first, last, headway_min }`（首末班、发车间隔），可按交路分别设置。
- **计算**：
  - 区间运行时间：用区间曲线长度加车型速度曲线估算；
  - 生成时刻表和车次（如 `UJ1-001`）；
  - 计算放在 Rust 里（命令行 `railway timetable`），浏览器端用 WebAssembly 复用同一份代码。
- **换乘搜索**：
  - 在虚构线路和真实地铁的联合路网上做最短时间搜索（Dijkstra / RAPTOR），换乘来自 `[[transfers]]` 和虚拟站台绑定，步行换乘按距离估时，有站台信息时按第 8 项的换乘类型细化；
  - 输入起终点，给出路线、换乘次数、预估时间和首末班提示。
- **待定**：真实地铁的运行时间用公开时刻表还是按同一模型估算。

### 6. 网页实时浏览虚拟线路的运营情况

- **目标**：在地图上看到「正在运行」的列车。列车按时刻表沿曲线移动，点击可查看车次、终点、下一站和预计到站时间。
- **功能**：
  - 时间轴（跟随当前时间，或拖动、加速播放）；
  - 早晚高峰的发车间隔变化；
  - 车站大屏视图（下一班车）。
- **实现**：纯前端模拟，基于第 5 项的时刻表计算，不需要后端，也不写文件；可选显示真实地铁的模拟列车。

### 7. 抽象拓扑图（无地图底图）

- **目标**：像官方线路图那样显示网络结构：横平竖直加 45°、站距均匀、换乘站清楚，可整网显示，也可只看某个学校或某条线。
- **实现**：
  - 由站点坐标和线路拓扑自动生成八向（octilinear）布局；
  - 上游 Rail Map Painter 原图的示意坐标可以作为初始布局；
  - 与真实地图视图共用筛选和选择，可导出 SVG/PNG。
- **数据**：布局默认自动计算，不入配置文件。若需要人工微调，微调坐标单独存放（如 `schematic/` 目录，一图一文件），不污染车站文件，避免合并冲突。
- **待定**：是否支持导出为 Rail Map Painter 格式，方便回流到上游仓库。

### 8. 虚拟站台实体化

- **目标**：虚拟站台不再只是地图上的一个点，而是有具体的站台和股道；能表达不同线路、不同方向各停哪个站台，以及多种换乘形式：
  - 同台换乘：两条线分列同一岛式站台两侧；
  - 节点换乘：十字、T 形、L 形交叉，经楼梯换乘；
  - 通道换乘：经连接通道换乘；
  - 站厅换乘与出站换乘；
  - 西班牙式站台：一条股道两侧都有站台，上下客分离。
- **数据**：都写在车站文件里，由车站一方维护，线路文件不用改：

  ```toml
  [[platforms]]
  id = "1"
  kind = "island"                       # island 岛式 | side 侧式 | spanish 西班牙式 | bay 尽端式
  length_m = 140
  tracks = [
    { id = "1", line = "sur/uj-1", dir = "+" },   # dir: + 沿交路站序方向，- 反向
    { id = "2", line = "sur/uj-3", dir = "-" },   # 同一岛式站台两侧 → 同台换乘
  ]
  binding = "station:shmetro/dongchuanlu"         # 可选：该站台位于哪个真实车站内

  [[transfers]]
  to = "sjtu-minhang/zhongyuan"
  kind = "passage"                      # same-platform | node | passage | concourse | out-of-station
  from_platform = "1"
  to_platform = "2"
  minutes = 3                           # 可选，否则按距离估算
  ```

  「上行/下行」的叫法由路网配置决定，数据里只记相对交路站序的方向 `+` 或 `-`，以免各线定义不一致。
- **校验**（`railway check`）：
  - 站台和股道 id 不重复；
  - 引用的线路存在，且经过本站；
  - 同一条线的同一方向不能同时停两个股道，除非显式允许；
  - 换乘两端的站台存在。
- **显示**：
  - 车站详情里画站台布局示意图：站台、股道、方向箭头、换乘连线及换乘类型；
  - 地图放大到一定级别时，沿线路切线方向画出站台矩形。
- **编辑器**：在车站表单的「站台布局」里增删站台、选站台类型，用下拉为每条股道指定线路和方向；换乘编辑器可选换乘类型并填写步行时间。
- **与其他项的关系**：
  - 第 5 项换乘搜索按站台关系计时（同台约 0–1 分钟，节点和通道按楼梯、距离估算）；
  - 第 6 项的列车停靠到具体股道；
  - 真实车站的站台可以后续从 OSM（`railway=platform` 及其 `ref`）导入，实现虚拟站台与真实站台的精确对接。
- **待定**：方向的统一叫法（上行/下行、内圈/外圈）；股道是否需要独立编号体系，以便日后支持配线和折返线。

### 其他待办

- 40 个 `location_source = "estimated"` 的车站需要人工校正位置，主要在医学院、瑞金医院和长宁校区。
- 社区数据的许可证待确定：上游 README 写的是 CC BY-NC-SA 4.0，LICENSE 文件为 MIT。

## 许可

代码为 MIT。社区数据源自上游仓库（原作者 wznmickey，华师大部分由水源用户 shipship 设计）。上游 README 声明 CC BY-NC-SA 4.0，LICENSE 文件为 MIT。OSM 数据 © OpenStreetMap contributors，ODbL。
