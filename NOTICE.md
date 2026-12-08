# 第三方代码与接口来源

UA PRO 按 MIT 许可分发。复用及改编代码的版权声明和完整 MIT 许可文本保留在 [LICENSE](LICENSE)，并随发行包提供。

## 复用及改编的代码

- **magpie-codex-profile 0.7.0**：Profile 配置、设置服务、New API 账号与调度及部分界面基于该版本复用和适配。参考包未提供可确认的公开仓库地址或提交号。许可证为 MIT，原始版权声明：`Copyright (c) 2026 Magpie Codex Profile contributors`。
- **[FischelChern/sub2api-magpie-plugin](https://github.com/FischelChern/sub2api-magpie-plugin)**：初始 Codex / Claude 转换模板及部分兼容算法在 `src/ua-transform.mjs` 中适配自 0.4.16，固定提交 [`a22d079b241e630fc05d4ed2890580156c7828dd`](https://github.com/FischelChern/sub2api-magpie-plugin/tree/a22d079b241e630fc05d4ed2890580156c7828dd)。许可证为 MIT，原始版权声明：`Copyright (c) 2026 sub2api-magpie-plugin contributors`。
- **[Guardinary/opencode-anyrouter-auth](https://github.com/Guardinary/opencode-anyrouter-auth)**：`src/newapi.mjs` 中的站点响应处理及 WAF challenge 解析算法含该项目的复用和改编代码。许可证为 MIT，原始版权声明：`Copyright (c) 2026 alexcarterio and contributors` 和 `Portions Copyright (c) 2026 ZhaoJun233`。本次来源核对快照为 [`edef08841332239c9fc9dcbc29bb4781898d8252`](https://github.com/Guardinary/opencode-anyrouter-auth/tree/edef08841332239c9fc9dcbc29bb4781898d8252)；最初采用的提交未记录，该快照不代表采用提交。

## 接口行为参考

以下项目用于核对接口路径、返回字段和认证约定。本节记录接口资料来源，不将其许可证改为本项目的 MIT 许可。

- **[kaipol/magpie-plugin-xingchi](https://github.com/kaipol/magpie-plugin-xingchi/tree/b17f009eb9d48b31d4155d1792138333de9a5710)**：参考提交 `b17f009eb9d48b31d4155d1792138333de9a5710` 的 Sub2API Panel、Custom、Redeem 签到及余额、令牌刷新接口约定；`src/sub2api.mjs` 为本项目独立实现的客户端。参考项目采用 MIT 许可，原始版权声明为 `Copyright (c) 2026 postdare`。
- **[roiding/opencode-agentrouter-auth](https://github.com/roiding/opencode-agentrouter-auth)**：AgentRouter 站点请求和登录行为的参考资料，对应本项目 `src/newapi.mjs`。参考项目采用 MIT 许可，原始版权声明为 `Copyright (c) 2026 alexcarterio and contributors`。本次核对快照为 [`8d839fe85f63e79f03b94b54caea4fa1e7655f16`](https://github.com/roiding/opencode-agentrouter-auth/tree/8d839fe85f63e79f03b94b54caea4fa1e7655f16)，最初参考的提交未记录。
- **[22952497/agentrouter-magpie](https://github.com/22952497/agentrouter-magpie/tree/db8d890ce5b081e5a099fd22ace8336856527320)**：参考提交 `db8d890ce5b081e5a099fd22ace8336856527320` 的登录即签到协议。参考项目采用 MIT 许可，原始版权声明为 `Copyright (c) 2026 ZhaoJun233`。
- **[Bitwise-One/magpie-anyrouter-balance](https://github.com/Bitwise-One/magpie-anyrouter-balance/tree/063ef1b59d5569431af16683c218f131f37caea3)**：0.3.1、提交 `063ef1b59d5569431af16683c218f131f37caea3` 仅作为旧版 AnyRouter Cookie 签到接口行为的参考。该版本标记为 `UNLICENSED`；本项目不以 MIT 许可分发该项目的实现代码。
- **[QuantumNous/new-api](https://github.com/QuantumNous/new-api/tree/be5e3153d9734ac0a24220d0694fc3fad2f208d3)**：参考提交 `be5e3153d9734ac0a24220d0694fc3fad2f208d3` 的 New API 接口、字段与鉴权约定，客户端在本项目实现。参考项目采用 AGPLv3；其实现代码未作为 MIT 代码移植到本项目。

未包含参考项目的用户配置、凭据、抓包、截图或其他运行数据。兼容模板用于已获授权的上游 API，不提供订阅 OAuth、设备认证、账单签名或额外访问权限。
