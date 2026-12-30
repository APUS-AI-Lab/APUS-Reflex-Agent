# Web 预装插件

在仓库根目录按项目说明安装依赖、构建并启动 Web 后，个人版和公共版均提供代码工作台与「设置 → 远程工作区」入口。两个插件都来自仓库内随附的工作区包，无需运行 `dsh plugin add`，启动时也不下载插件。无界面评测、SDK 和基础组合包不登记这两个插件。

## 使用与授权

- **代码工作台**：在会话中打开工作台，选择工作区内的目录或文件。右键文件夹可将路径插入当前会话的可编辑草稿。含空格的路径会加引号，不展开目录、不自动发送。工具读取引用时只返回本会话中已随消息提交的引用。文件读写按会话工作目录检查；没有会话标识时使用宿主工作区。工作台操作的是宿主文件，不把它当作远端文件编辑器。
- **远程工作区**：默认只显示未授权提示，不创建 SSH 连接池、不注册远程工具。公共实例不能借用个人实例的授权。仅当运维人员已将服务进程、主目录、工作区、凭据和会话按用户隔离，并另外获准启用 SSH 时，才在该个人实例启动环境中同时设置 `APUS_PERSONAL_SPACES=1` 和 `APUS_REMOTE_ACCESS=1`。这两个标记不是隔离机制。授权后还需用户自行绑定主机与目录。停用时先保存远程编辑并断开连接，再撤销实例授权并重启该实例。
- **停用单个插件**：先保存编辑内容，再在 Web profile 的 `cordis.patch.yml` 中按 `id` 将对应行设为 `disabled: true`，例如下面的配置。已有配置层在默认组合包之后生效。若已手工安装同名包，先核对来源和启停配置，避免重复注册；预装不替用户卸载旧包。

```yaml
- id: dsh-remote
  disabled: true
```

## 来源、适配和校验

[锁定清单](plugins.lock.json)记录各包上游提交、版本、原始压缩包和本地运行文件的 SHA-256。根目录的 [pnpm 锁文件](../../pnpm-lock.yaml)固定第三方运行依赖。[Web 组合包](../../packages/bundle/web-app/cordis.patch.yml)采用两个上游配置中的同名宿主行，通过包的 `./client` 导出加载浏览器端。

| 上游与版本 | 随附文件与适配 |
|---|---|
| [Hades-Z/dsh-code-ui](https://github.com/Hades-Z/dsh-code-ui) `1.6.7-folder.1` | [MIT 许可](dsh-code-ui/LICENSE)、[适配差异](dsh-code-ui.patch)。保留文件夹引用，限制工作区路径，按会话隔离引用和备注，关闭在线检查、自更新和自卸载。语法高亮与主题另附 [Highlight.js](dsh-code-ui/lib/vendor/highlight.LICENSE) 和 [Dracula](dsh-code-ui/lib/vendor/dracula.LICENSE) 许可。 |
| [flymysql/dsh-remote](https://github.com/flymysql/dsh-remote) `2.6.0` | [MIT 许可](dsh-remote/LICENSE)、[适配差异](dsh-remote.patch)。未授权时只注册状态、拒绝和更新锁定接口。禁用启动自修复、更新、安装心跳和自动安装 Unidock。保留包内 [ssh2](dsh-remote/lib/vendor/ssh2/LICENSE) 和 [jsdiff](dsh-remote/lib/vendor/jsdiff/LICENSE)；直接声明内置 ssh2 使用的 `asn1` 与 `bcrypt-pbkdf`。 |

适配对象是本项目的 DSH `0.1.7-rc.2`。两个包使用项目内的 Cordis、Schemastery 和工具服务。远程插件使用项目锁定的 `yaml` 解析器。补丁记录运行文件与上游的差异，不含上游测试、开发工具和示例图片。

在根目录执行 `node scripts/verify-preinstalled-web-plugins.mjs` 可独立复查来源、版本、Web 注册与文件摘要；默认安装的 `preinstall` 也会运行此检查。摘要按相对路径排序后，对每个文件的路径和内容摘要组成的二维数组进行 JSON 编码，再计算 SHA-256。只排除包根的 `node_modules`。执行 `node --test deploy/tests/preinstalled-web-plugins.test.mjs` 可核对漏文件、替换仓库、内容变化与重复注册均被拒绝。检查不代替真实浏览器和获准 SSH 环境的功能验证。
