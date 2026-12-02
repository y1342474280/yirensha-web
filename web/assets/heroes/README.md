# 英雄立绘 / 头像

把图片按**英雄名**命名，直接丢进对应文件夹，然后 `npm run build` 就会自动打包进网页。
不需要改任何代码。

```
assets/heroes/
  portrait/    立绘，3:4 竖图（英雄选择界面用）  ← 你放这里
  avatar/      头像，1:1 方图（决斗界面的玩家面板用）← 你放这里
  opt/         压缩后的成品（构建时自动生成，**不用管**）
```

## 命名规则

文件名 = 英雄名，扩展名随便（png / jpg / jpeg / webp / avif 都认）：

```
portrait/白起.png
portrait/祖冲之.jpg
avatar/白起.png
avatar/祖冲之.png
```

英雄名必须和 `web/src/core/heroes.ts` 里的一致，目前共 12 个：

```
祖冲之  晏婴  萧何  柳如是  谢道韫  项羽  李世民  红拂女  白起  鲁班  李通崖  薛涛
```

> 同一个英雄，立绘和头像可以一个放一个不放 —— 各自独立生效。

## 缺图会怎样

不会报错、不会出现破图。界面会自动用**占位版式**：

- 立绘位置 → 书脊样式的竖排英雄名 + 朱砂印章
- 头像位置 → 圆形墨色底 + 英雄名的第一个字

所以可以先放一部分，剩下的以后再补。

## 尺寸建议

> 立绘用 **3:4**（比 9:16 好获得，裁切也少）。界面里立绘栏是 132px 宽、
> 高度跟着卡片走，3:4 的图基本不会被裁掉多少。

| 用途 | 比例 | 建议像素 | 说明 |
|---|---|---|---|
| 立绘 | 3:4 | 750×1000 或 900×1200 | 以 `object-fit: cover` 填充，主体尽量居中偏上 |
| 头像 | 1:1 | 512×512 | 圆形裁切（`border-radius: 50%`），脸放中间 |

**原图不用自己压** —— 构建时自动压（见下）。

## 构建时发生了什么

```
npm run build
  └─ tools/opt_hero_art.mjs   压缩：立绘→600px 宽、头像→256px 宽，统一 JPEG
  └─ tools/gen_hero_art.mjs  生成清单：src/ui/heroArt.gen.ts（网页用哪些图）
  └─ esbuild                 打包
```

`opt_hero_art.mjs` 用项目里**已经装好**的 Playwright + canvas 做缩放重编码
（这台机器没外网，装不了 sharp / Pillow）。按「文件名 + 修改时间 + 大小」缓存，
没动过的图直接跳过，重复构建是秒过的。

压完的成品放在 `assets/heroes/opt/`，**部署时只上传 opt/**（`assets/.assetsignore`
把 `portrait/`、`avatar/` 源目录排除了）——原图动辄 7MB，全传上去又慢又占空间。

## 为什么图片不进 Worker 脚本

最早是把图片 base64 内嵌进 Worker 脚本。11 张立绘就 1.3MB，base64 之后脚本涨到
**4.3MB**，撞上 Cloudflare 的脚本体积上限（免费 3MB / 付费 10MB），再放几张就部署不了。

现在改成走 Cloudflare 的 **Assets 绑定**（`wrangler.jsonc` 里的 `assets`）：

- 图片是**真实文件**，能走 CDN 缓存
- Worker 脚本回到 **1.7MB**，加多少图都不涨
- 本地双击 `index.html` 和线上访问用的是同一份 URL

## 手工命令

```bash
npm run art:opt    # 只压图
npm run art        # 只生成清单
npm run build      # 压图 + 生成清单 + 打包（平时用这个就行）
```
