# 上海高校铁路 · 社区数据

这里是「上海高校铁路」（SUR）的社区共创数据：学校、虚构线路、车站和车型。欢迎所有人向 **`community` 分支**提交 PR。

本分支以 git submodule 的形式挂在同一仓库 [`main` 分支](https://github.com/wznmickey/OpenRailwaySchool/tree/main)（主体框架）的 `community/` 目录下。主体框架里有网页编辑器、校验工具和真实上海地铁数据：

```sh
git clone --recursive https://github.com/wznmickey/OpenRailwaySchool.git
cd OpenRailwaySchool/community      # 这里就是 community 分支，改完在这里 commit / push
```

## 怎么参与

**在网站上编辑（推荐，不用装任何东西）**

1. 打开部署好的网站，切到「编辑」，修改线路或车站。
2. 点「预览 / 提交 PR…」查看逐行 diff。
3. 点「在 GitHub 提交 PR…」，按钮会跳到 GitHub 的编辑/新建页面（内容已复制或预填）。
4. 提交时选「Propose changes」，GitHub 会自动 fork 并向 `community` 分支开 PR。CI 会用 `main` 分支的校验器运行 `railway check`。

**本地运行**：按主体框架 README 启动 `railway serve`，保存的文件直接写进 `community/`，在该目录里 `git commit`、push，然后开 PR。

**直接改 TOML**：一个实体一个文件，文件路径就是 id，格式见主体框架 README。

## 规则

- **线路编号** `U{学校代码}-{序号}`，如 `UJ-1`（线路名「UJ-1线」，文件 `lines/sur/uj-1.toml`）：
  - 学校代码见 `orgs/*.toml` 的 `code`（交大 `J`，华师大 `H`）；
  - 新线路取该校下一个未用序号，编辑器会自动填写；
  - 不要为了排序给已有线路改号。
- **新学校**：新增 `orgs/<id>.toml`，取一个未被占用的大写字母作为 `code`。车站放在 `stations/<学校>-<校区>/`。
- **id**：小写字母、数字和 `-`，建议用拼音。编辑器新建车站时会给一个随机后缀，避免多人同时新建时撞名，可以改成拼音。
- **不要排序、不要重排**已有文件里的内容：只改需要改的行，这样别人的 PR 才能顺利合并。
- **真实车站**（`station:shmetro/...`）属于主体框架。如果虚构线路要停靠真实车站，请新建一个社区车站并绑定：

  ```toml
  [[bindings]]
  target = "station:shmetro/dongchuanlu"
  role = "platform"   # 虚拟站台；站外换乘用 transfer
  ```

- 坐标使用 **WGS-84**（与 OpenStreetMap 一致），不要直接粘贴高德/百度坐标。`location_source = "estimated"` 的车站位置是估算的，欢迎校正。

## 目录

```text
networks/sur.toml        网络定义（编号格式、站码格式）
orgs/                    学校与校区
train-types/             车型
stations/<目录>/         车站（校区目录如 sjtu-minhang；校外地点用行政区目录如 minhang）
lines/sur/               线路
```

## 来源与许可

初始数据导入自 [Minhang_University_Railway](https://github.com/wznmickey/Minhang_University_Railway)。原作者 wznmickey，华师大部分由水源用户 shipship 设计；感谢 https://shuiyuan.sjtu.edu.cn/t/topic/295957 中所有提供想法的人。上游 README 声明 CC BY-NC-SA 4.0，LICENSE 文件为 MIT，本仓库的许可待维护者确定。
