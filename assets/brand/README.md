# Alaya 默认图标

<img src="../../public/brand.svg" alt="Alaya" width="128" height="128">

图标用上扬的弧线构成字母 A 的横画，右上角是一颗朱红色的种子。深色底和暖白字与工作站页面一致。

| 文件 | 用途 |
| --- | --- |
| [brand.svg](../../public/brand.svg) | 可编辑的原图，工作站页眉、空工位和浏览器标签使用 |
| [alaya.png](../../public/alaya.png) | 1024 × 1024 透明圆角图标 |
| [alaya.ico](../../public/alaya.ico) | Windows 快捷方式及网站图标，内含 16、24、32、48、64、128、256 像素七种尺寸 |

修改 SVG 后，在可用 `sharp` 的开发环境中执行 `node release/build-icon.mjs` 可重新导出 PNG 和 ICO。也可通过 `ALAYA_SHARP_PATH` 指定本机的模块目录。工作站运行与安装包构建均直接使用已导出的图标。
