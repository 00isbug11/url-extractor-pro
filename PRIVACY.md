# 隐私政策

- 扩展名称：URL 提取器 Pro
- 最后更新：2026-09-29
- 适用版本：2.4 及之后

## 一、概述

URL 提取器 Pro（下称"本扩展"）是一个在浏览器本地运行的标签页与历史记录 URL 整理工具。

**本扩展不收集、不上传、不共享、不售卖任何用户数据。** 所有数据处理都在用户本机浏览器内完成，开发者无法访问用户的任何数据。

## 二、本扩展会访问哪些数据

| 数据类别 | 触发时机 | 用途 | 存放位置 | 是否离开本机 |
| --- | --- | --- | --- | --- |
| 标签页标题与 URL | 仅在用户点击"提取所有 URL"时 | 按用户选择的范围（当前窗口 / 所有窗口）生成 URL 列表，供筛选、去重、导出 | 浏览器内存、`chrome.storage.session` | 否 |
| 所有标签页的 URL | 仅在用户点击"清理重复标签页"时 | 在本地按 URL 归并同一页面的标签页，保留 1 个、关闭其余；固定标签页不关 | 浏览器内存（不写入存储） | 否 |
| 浏览历史条目（标题、URL、访问次数、最后访问时间） | 先经用户单独授权（首次点击"提取历史记录"时申请，属于可选权限），之后仅在用户再次点击"提取历史记录"时 | 按用户设定的关键词和时间范围检索，结果展示在弹窗内并可用于导出 | 浏览器内存、`chrome.storage.session` | 否 |
| 用户偏好设置（打开间隔、去重开关、提取范围、打开来源、新窗口选项） | 用户修改这些选项时 | 下次打开弹窗时恢复用户上次的选择 | `chrome.storage.local` | 否 |
| 用户粘贴或导入的 URL 文本、本地文件内容 | 仅在用户主动粘贴、导入文件或点击导出时 | 解析成 URL 列表用于批量打开，或生成 TXT / JSON 文件下载 | 浏览器内存、`chrome.storage.session` | 否 |
| 剪贴板（仅写入） | 仅在用户点击"复制"时 | 把当前列表的 URL 写入剪贴板 | 系统剪贴板 | 否 |
| 批量打开任务进度（已完成数、总数、失败数） | 用户发起批量打开时 | 在扩展图标徽标上显示进度，并在弹窗重新打开时恢复显示 | `chrome.storage.session` | 否 |

上述所有数据都**不会**被发送到任何服务器，包括开发者自建的服务器。

## 三、本扩展不会做的事

- 不收集、不上传、不共享、不售卖任何用户数据。
- 不包含任何形式的统计、埋点或分析 SDK。
- 不包含远程代码，不使用 `eval` 或动态函数构造。
- 不读取网页内容，不向网页注入脚本。
- 不使用 Cookie，不做设备指纹识别。
- 不将数据用于广告投放、用户画像、信用评估、借贷或任何与扩展功能无关的用途。
- 不使用或转移数据来判断信用度、用于借贷目的。

## 四、数据存储位置与保留时间

- `chrome.storage.session`：本次浏览器会话内有效，关闭浏览器后自动清空。用于保存当前 URL 列表、输入框内容和批量任务进度。
- `chrome.storage.local`：保存在本机浏览器的扩展存储中，用于保存用户偏好设置。不会跨设备同步。
- 以上数据均只存在于用户本机，用户卸载本扩展后由浏览器一并删除。

## 五、权限与用途

| 权限 | 用途 |
| --- | --- |
| `tabs` | 读取标签页标题和 URL 以生成列表；批量打开时创建标签页或窗口；点击列表条目时在后台标签页打开；清理重复标签页时读取所有标签页 URL 比对并关闭重复项 |
| `history`（可选，运行时申请） | 仅在用户主动点击"提取历史记录"时，按关键词和时间范围检索浏览历史。该权限不在安装时索取，首次使用时由用户单独授权；拒绝授权不影响其他任何功能 |
| `storage` | 保存会话数据（URL 列表、输入框内容、任务进度）与用户偏好设置 |

本扩展**不申请**任何主机权限（`host_permissions`），因此无法读取或修改任意网站的页面内容。

安装时只声明 `tabs` 与 `storage` 两个权限，因此安装页不会出现"读取和更改您的浏览记录"警告。`history` 声明为可选权限（`optional_permissions`），只有在用户主动点击"提取历史记录"并由用户确认授权后才会生效。

## 六、第三方

本扩展不集成任何第三方服务、SDK、库或字体。所有代码均随扩展一同分发，运行时不会发起任何网络请求。

## 七、用户如何删除自己的数据

- 清空弹窗内的列表与输入框：手动删除内容即可。
- 清除会话数据：关闭浏览器会自动清空 `chrome.storage.session`。
- 清除全部数据：在浏览器扩展管理页面移除本扩展，浏览器会一并删除本扩展的全部本地存储。

## 八、儿童隐私

本扩展不面向儿童设计，也不会主动收集任何用户的个人信息，包括儿童的个人信息。

## 九、政策变更

若本政策发生变更，将随扩展版本更新一并发布，并更新本文档顶部的"最后更新"日期。若变更涉及数据处理方式的实质性变化，会在扩展的版本更新说明中明确提示。

## 十、联系方式

如有隐私相关问题，请通过扩展在 Chrome 应用商店详情页中公示的开发者联系方式反馈。

---

## English Summary

URL Extractor Pro runs entirely in your browser. It does **not** collect, transmit, share, or sell any user data.

- **What it accesses**: tab titles and URLs (only when you click "Extract All URLs"), browsing history entries (only after you separately grant the optional permission and then click "Extract History", limited to the keyword and time range you set), the URLs of all open tabs (only when you click "Clean Up Duplicate Tabs", compared in memory to close duplicates), your preference settings, and text or files you paste or import.
- **Where data goes**: nowhere. Everything stays in your browser (`chrome.storage.session` for the current session, `chrome.storage.local` for your preferences). No network requests are made at runtime.
- **What it never does**: no analytics, no tracking, no remote code, no `eval`, no cookies, no fingerprinting, no advertising use, no credit or lending use.
- **Permissions**: `tabs` (build the URL list, open tabs, and clean up duplicate tabs) and `storage` (save your list and preferences) at install time. `history` is an **optional** permission requested at runtime, only when you first click "Extract History"; declining it leaves every other feature working. No host permissions are requested.
- **Deleting your data**: closing the browser clears session data; removing the extension deletes all locally stored data.
