# 筑图 · 建筑图纸在线预览（JZSJ）

在浏览器里直接打开 **PDF / DWG / DXF** 建筑图纸，支持**按图层显示 / 隐藏**。
所有解析都在本地浏览器中完成，图纸**不会上传**到任何服务器。

## 功能

| 功能 | PDF | DWG | DXF |
| --- | :-: | :-: | :-: |
| 矢量渲染、无级缩放、拖动平移、触屏双指缩放 | ✅ | ✅ | ✅ |
| 图层面板：开关、全开 / 全关 / 反选、“仅此”单独显示、搜索 | ✅（OCG 可选内容组） | ✅ | ✅ |
| 中文不乱码 | ✅ 内置 CMap 字库映射 | ✅ 自动识别 GBK / Big5 / UTF-8 | ✅ 自动识别 GBK / Big5 / UTF-8 |
| 模型空间 / 布局（图纸空间 + 视口）切换 | 多页翻页 | ✅ | ✅ |
| 测量距离（端点捕捉） | — | ✅ | ✅ |
| 深色 / 浅色背景、黑白打印预览 | 背景 | ✅ | ✅ |
| 导出当前视图为 PNG | ✅ | ✅ | ✅ |

支持的 CAD 图元：直线、多段线（含凸度、线宽）、圆、圆弧、椭圆、样条、单行 / 多行文字（含 `\P`、`\H`、`\C`、`\S` 堆叠、`%%c` `%%d` `%%p` 等控制码）、块参照（嵌套、阵列、属性）、标注、引线、多重引线、填充（实体 / 图案 / 渐变）、实体填充、宽线、表格、多线、构造线、射线、遮罩，以及**天正等第三方软件自定义对象的代理图形**。线型（虚线、点划线）按 `LTSCALE` 显示。

### 关于“不乱码”

* **DXF**：读取 `$ACADVER` 与 `$DWGCODEPAGE`；R2007 以后按 UTF-8，R2004 及以前按声明的代码页解码。很多国产软件导出的 DXF 声明为 `ANSI_1252` 但实际是 GBK，本工具会对全部字符串做统计检测并自动纠正。
* **DWG**：R2007+ 为 Unicode；R2004 及以前按图纸代码页（如 `ANSI_936`）解码，同样带自动纠错。
* 支持 `\U+XXXX`、`\M+5XXXX` 等 CAD 转义字符。
* 若个别图纸仍不正确，可在“图纸信息 → 文字编码”中手动指定，图纸会立即重新解析。
* **PDF**：使用 pdf.js，并内置 CMap 与标准字体数据，未嵌入字体的中文 PDF 也能正确显示。
* 设备缺少中文字体时（极少数 Linux 环境）会按需加载 Noto Sans SC 网络字体。

## 使用

打开网页 → 点击 **打开图纸** 或把文件拖进页面。也可以用地址参数直接打开某个文件：

```
index.html?src=samples/plan-r2000.dwg
```

`samples/` 目录中附带 4 个示例：GBK 编码的 R2000 DXF、UTF-8 的 R2018 DXF、R2000 DWG、带 7 个图层的两页 PDF。

快捷键：`+` / `-` 缩放，`F` 全图，`Esc` 退出测量，PDF 中 `←` / `→` 翻页。

## 部署

纯静态网站，无需构建，无需后端。任何静态服务器都可以：

```bash
# 本地预览（需通过 http 访问，直接双击 index.html 打开时浏览器会阻止 Worker / WASM）
python3 -m http.server 8080
# 然后访问 http://localhost:8080/
```

GitHub Pages：仓库 Settings → Pages → 选择分支和根目录即可。

## 目录

```
index.html            页面
css/style.css         样式
js/main.js            应用入口：文件打开、图层面板、工具栏
js/gestures.js        鼠标 / 触摸手势
js/cad/worker.js      Web Worker：在后台线程解析 DWG / DXF
js/cad/parse.js       解析流程：LibreDWG 读取 → 编码检测与修复 → 生成场景
js/cad/scene.js       图元 → 可绘制场景（块展开、OCS 变换、填充图案、线型、分块索引）
js/cad/text.js        编码修复、CAD 控制码、MTEXT 格式解析、中文字体映射
js/cad/proxy.js       代理图形解码（天正等自定义对象）
js/cad/viewer.js      Canvas 2D 渲染器：缩放平移、图层、布局视口、文字排版、测量
js/cad/aci.js         AutoCAD 颜色索引表
js/pdf/viewer.js      PDF 渲染与 OCG 图层
vendor/libredwg/      LibreDWG WebAssembly（@mlightcad/libredwg-web 0.9.11，GPL-3.0）
vendor/pdfjs/         pdf.js 6.5（Apache-2.0）及 CMap / 标准字体
samples/              示例图纸
```

## 已知限制

* DWG 解析基于 LibreDWG，支持 R14 ～ 2018 格式；极个别损坏或特殊结构的文件可能无法读取，可在 CAD 中另存为 DXF 后打开。
* 三维实体（ACIS）、面域、外部参照、光栅图片内容暂不显示（图片显示外框）。
* SHX 形字体用系统字体近似替代，文字宽度可能与 CAD 中略有差异。
* 天正对象依赖文件中保存的代理图形；若保存时关闭了代理图形，请先在天正中“图形导出”为 T3 格式。

## 许可

本项目使用了 GPL-3.0 许可的 LibreDWG（`vendor/libredwg`，对其 `dist/libredwg-web.js` 做了一处修改：保留自定义对象的代理图形），因此整体按 **GPL-3.0** 发布，见 `LICENSE`。pdf.js 为 Apache-2.0 许可，见 `vendor/pdfjs/LICENSE`。
