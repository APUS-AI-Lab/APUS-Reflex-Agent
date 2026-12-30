# P8b：运行制品清单入口

阶段：P8b 构建清单切片，2026-12-12 17:33–17:58 UTC；已通过清单工具和现有运行时读取的隔离验证。正式监控装配另按 P8b 接续。

基线：APUS `f94d851fde` 和 [H0](H0-baseline.md)。改动 [构建入口](../../../scripts/build.ts)、[清单工具](../../../scripts/runtime-build-manifest.ts)、[清单测试](../../../scripts/runtime-build-manifest.spec.ts)、[运行时核验](../../../packages/boot/app-boot/src/runtime-build-manifest.ts)、[脚本配线](../../../package.json) 和 [容器说明](../../../Dockerfile)。不改正式发送端或真实容器。

入口与证据：完整 `pnpm run build` 最后生成正式清单，仅记录实际知道的源码提交和工作树状态；`pnpm run build:lib:host` 与 `pnpm run build:runtime:targeted --filter <package>` 在命令成功后更新当前字节清单，不把可能混装的产物归为一个源码提交。已授权的容器复制结束后，从 `/workspace` 执行 `pnpm run runtime-build-manifest --adopt <candidate>` 可按候选清单的 SHA-256 验证目标文件，验证成功才原子替换正式清单；不重新计算并接受不匹配的候选。`--verify` 可单独复核。清单覆盖指定评测与 System3 补丁，不纳入 `.env` 和编译中间文件。

测试：APUS 根目录，Node 22.20.0，`./node_modules/.bin/vitest run scripts/runtime-build-manifest.spec.ts packages/boot/app-boot/tests/runtime-facts.spec.ts packages/sdk/server/tests/runtime-features.spec.ts`，3 文件，10 项通过、0 失败、0 跳过，退出 0。改前两个实际 CLI 用例因未实现 `--workspace-current` 及 `--adopt` 失败，随后复现配置不在摘要内；各自改后同组通过。候选复制反例以不一致的目标字节验证不会替换旧清单。

证据：入口 RED（本地日志：`H8b-manifest-red.log`）、配置 RED（本地日志：`H8b-deploy-files-red.log`）、最终回归（本地日志：`H8b-manifest-final.log`）。没有运行本机构建、Docker 构建或真实容器复制；未将测试夹具输出称为部署制品。远端同版构建、启动和验证需另有许可。

已知缺口：P8b 的原生后端装配、重启补发、共用请求视图及实际运行事实尚待接线；该记录不替代 H8b 全阶段验收或 P10 部署候选。
