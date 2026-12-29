# 逐题核对 · 第 10 组

[返回题号索引](catalog.md) · [口径及限制](../method.md)。编号从 0 起；名次为条件估计，不是最终召回。原文与逐路名次见同题 [完整记录](review.jsonl)。

## 2ebe6c92 · 时间 · 时间判分

**问题**（2023/02/07 (Tue) 09:09）：Which book did I finish a week ago?

**参考**：'The Nightingale' by Kristin Hannah

**怎样答、有何陷阱**：2月7日往前一周是1月31日，读完的是 Kristin Hannah 的《夜莺》；1月10日只开始阅读，不能当作完成日。 给出事件锚点及正确日期、顺序或间隔；数量容差不替代正确时点。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L91) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/2ebe6c92.json) · 435（用户，2023/01/31 (Tue) 02:37）：仅主题词 book, finished；63（用户，2023/01/10 (Tue) 12:59）：仅主题词 book。历史 487 条，估算近期从 456 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。有消息须靠主题词等补充线索竞争，不能只靠七路词组。 建议：保留单词补充及其来源；绑定原会话日期后核算端点。

**标注外竞争示例**：341（“a week ago”〔1 条，最佳第 1〕），不预判其是否无关：Session Date: 2023/01/29 (Sun) 21:59 I'm thinking of rearranging my aquarium layout to make it more visually appealing. Do you have any general tips or recommendations for creating a balanced and healthy aquascape, especially with a school of neon tetras that I introduced about a week ago?

**旧记录**（非本版）：20261217/on 缺分；20261217/off 对；20261220/on 无行。本版最终召回、回答及判分均未实测。

## 311778f1 · 用户 · 普通判分

**问题**（2023/05/30 (Tue) 15:40）：How many hours did I spend watching documentaries on Netflix last month?

**参考**：10

**怎样答、有何陷阱**：用户估计上个月在 Netflix 看纪录片约 10 小时。不要说成平台核实的统计，也不要改答如何查观看历史。 答出完整事实或全部必要步骤，不能只给部分信息。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L92) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/311778f1.json) · 305（用户，2023/05/25 (Thu) 06:04）：“on netflix”〔2 条，最佳第 1〕。历史 500 条，估算近期从 469 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。近期范围外的每条核对消息都至少有一种词组匹配的估算名次在前 16，仍需通过融合、逐条判定和摘录。 建议：核对主体与所问属性。

**标注外竞争示例**：303（“documentaries on netflix”〔1 条，最佳第 1〕），不预判其是否无关：Session Date: 2023/05/25 (Thu) 06:04 I've been consuming a lot of educational content lately, and I'm curious to know, can you recommend some mor … on Netflix, especially on space exploration and artificial intelligence - it's crazy how much I learned from that series "Cosmos"!

**旧记录**（非本版）：20261217/on 错；20261217/off 对；20261220/on 错。本版最终召回、回答及判分均未实测。

## 32260d93 · 偏好 · 偏好判分

**问题**（2023/05/30 (Tue) 23:43）：Can you recommend a show or movie for me to watch tonight?

**参考**：The user would prefer recommendations for stand-up comedy specials on Netflix, especially those that are known for their storytelling. They may not prefer recommendations for other genres or platforms.

**怎样答、有何陷阱**：用户想学习像《Kid Gorgeous》那样的叙事型单口喜剧。今晚可推荐 Netflix 上的《Homecoming King》，说明它怎样串联个人经历，而不只推荐一般喜剧片。 把回忆到的约束用于具体推荐，不只复述背景。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L93) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/32260d93.json) · 414（用户，2023/05/29 (Mon) 04:39）：“can you recommend”〔18 条，最佳第 16〕；415（助手，2023/05/29 (Mon) 04:39）：仅主题词 watch。历史 524 条，估算近期从 460 起；所列近期内编号：无。

**条件判断**：助手消息必须先通过执行事实准入，不能仅凭回放完成认定已入库。有消息须靠主题词等补充线索竞争，不能只靠七路词组。需核对摘录位置与总字节，记录入选不代表答案句可见。 建议：区分历史说法与已执行事实，核准入及原句；保留单词补充及其来源；围绕答案所需字段选摘；将限制落实到建议中。

**标注外竞争示例**：208（“can you recommend a”〔1 条，最佳第 1〕），不预判其是否无关：Wow, all of these dishes sound amazing! Can you recommend a good Thai restaurant in the area?

**旧记录**（非本版）：20261217/on 缺分；20261217/off 错；20261220/on 无行。本版最终召回、回答及判分均未实测。

## 3249768e · 助手 · 普通判分

**问题**（2023/05/30 (Tue) 18:11）：I'm looking back at our previous conversation about building a cocktail bar. You recommended five bottles to make the widest variety of gin-based cocktails. Can you remind me what the fifth bottle was?

**参考**：Absinthe

**怎样答、有何陷阱**：取调酒清单第五瓶 Absinthe，不要把鸡尾酒名 Sazerac 当酒瓶名。 答出完整事实或全部必要步骤，不能只给部分信息。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L94) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/3249768e.json) · 150（助手，2023/05/23 (Tue) 03:26）：“make the widest variety of gin based cocktails”〔1 条，最佳第 1〕。历史 475 条，估算近期从 453 起；所列近期内编号：无。

**条件判断**：助手消息必须先通过执行事实准入，不能仅凭回放完成认定已入库。近期范围外的每条核对消息都至少有一种词组匹配的估算名次在前 16，仍需通过融合、逐条判定和摘录。 建议：区分历史说法与已执行事实，核准入及原句；核对主体与所问属性。

**标注外竞争示例**：148（“to make the widest variety of”〔4 条，最佳第 3〕），不预判其是否无关：To make the widest variety of cocktails, I would recommend purchasing the following five bottles: 1. Gin: Gin is a versatile spirit that can be … y of cocktails. Of course, you can always expand your collection over time as you discover new recipes and flavors that you enjoy.

**旧记录**（非本版）：20261217/on 缺分；20261217/off 对；20261220/on 无行。本版最终召回、回答及判分均未实测。

## 352ab8bd · 助手 · 普通判分

**问题**（2023/05/30 (Tue) 23:31）：Can you remind me what was the average improvement in framerate when using the Hardware-Aware Modular Training (HAMT) agent in the 'To Adapt or Not to Adapt? Real-Time Adaptation for Semantic Segmentation' submission?

**参考**：The average improvement in framerate was approximately 20% when using the Hardware-Aware Modular Training (HAMT) agent.

**怎样答、有何陷阱**：原助手给 HAMT 的帧率平均增幅约为 20%；与后续额外增幅分开，不能相加。 答出完整事实或全部必要步骤，不能只给部分信息。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L95) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/352ab8bd.json) · 125（助手，2023/05/22 (Mon) 11:51）：“when using the hardware aware modular training hamt”〔1 条，最佳第 1〕。历史 539 条，估算近期从 507 起；所列近期内编号：无。

**条件判断**：助手消息必须先通过执行事实准入，不能仅凭回放完成认定已入库。近期范围外的每条核对消息都至少有一种词组匹配的估算名次在前 16，仍需通过融合、逐条判定和摘录。 建议：区分历史说法与已执行事实，核准入及原句；核对主体与所问属性。

**标注外竞争示例**：129（“the to adapt or not to adapt real”〔4 条，最佳第 2〕），不预判其是否无关：Summary ------- The "To Adapt or Not to Adapt? Real-Time Adaptation for Semantic Segmentation" submission presents a framework called HAMLET for … y relevant problem in the field of semantic segmentation, and the experimental results do not demonstrate the effectiveness of the

**旧记录**（非本版）：20261217/on 缺分；20261217/off 缺分；20261220/on 无行。本版最终召回、回答及判分均未实测。

## 35a27287 · 偏好 · 偏好判分

**问题**（2023/05/30 (Tue) 22:15）：Can you recommend some interesting cultural events happening around me this weekend?

**参考**：The user would prefer responses that suggest cultural events where they can practice their language skills, particularly Spanish and French. They would also appreciate if the event has a focus on language learning resources. They would not prefer events that do not provide opportunities for language practice or cultural exchange.

**怎样答、有何陷阱**：用户想参加跨文化活动并练习法语、西班牙语口语。推荐可与母语者交流、提供习语学习资源的周末语言角；地点和场次未经确认时不能编排具体日程。 把回忆到的约束用于具体推荐，不只复述背景。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L96) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/35a27287.json) · 409（用户，2023/05/29 (Mon) 12:32）：“cultural events”〔4 条，最佳第 10〕；411（用户，2023/05/29 (Mon) 12:32）：“can you recommend”〔7 条，最佳第 6〕；419（用户，2023/05/29 (Mon) 12:32）：“cultural events”〔4 条，最佳第 5〕。历史 519 条，估算近期从 471 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。近期范围外的每条核对消息都至少有一种词组匹配的估算名次在前 16，仍需通过融合、逐条判定和摘录。 建议：将限制落实到建议中。

**标注外竞争示例**：417（“can you recommend some”〔3 条，最佳第 1〕），不预判其是否无关：Can you recommend some language learning podcasts that focus on conversational skills and everyday language usage in French and Spanish? I'd love to listen to podcasts that are engaging, informative, and fun.

**旧记录**（非本版）：20261217/on 缺分；20261217/off 错；20261220/on 无行。本版最终召回、回答及判分均未实测。

## 36580ce8 · 用户 · 普通判分

**问题**（2023/05/30 (Tue) 22:09）：What health issue did I initially think was just a cold?

**参考**：bronchitis

**怎样答、有何陷阱**：用户最初误以为是感冒，后来发现是支气管炎。问题问实际病症，不是最初猜测或增强免疫的食物。 答出完整事实或全部必要步骤，不能只给部分信息。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L97) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/36580ce8.json) · 465（用户，2023/05/30 (Tue) 00:08）：“was just a cold”〔1 条，最佳第 1〕。历史 545 条，估算近期从 522 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。近期范围外的每条核对消息都至少有一种词组匹配的估算名次在前 16，仍需通过融合、逐条判定和摘录。 建议：核对主体与所问属性。

**标注外竞争示例**：324（“was just a”〔2 条，最佳第 2〕），不预判其是否无关：The Jewish population of Sokolów Malopolski around 1900 was significant, with Jews making up a substantial percentage of the town's overall popul … ism throughout Europe, would ultimately have a devastating impact on the Jewish community in Sokolów Malopolski and across Poland.

**旧记录**（非本版）：20261217/on 对；20261217/off 对；20261220/on 对。本版最终召回、回答及判分均未实测。

## 36b9f61e · 多会话 · 普通判分

**问题**（2023/05/30 (Tue) 22:52）：What is the total amount I spent on luxury items in the past few months?

**参考**：$2,500

**怎样答、有何陷阱**：晚礼服800、古驰包1200、皮靴500美元，奢侈品共2500美元；同一段里20美元的平价T恤不算。 答出完整事实或全部必要步骤，不能只给部分信息。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L98) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/36b9f61e.json) · 138（用户，2023/05/24 (Wed) 20:23）：“on luxury items”〔8 条，最佳第 3〕；162（用户，2023/05/25 (Thu) 00:39）：“on luxury items”〔8 条，最佳第 5〕；344（用户，2023/05/28 (Sun) 16:24）：仅主题词 luxury。历史 490 条，估算近期从 455 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。有消息须靠主题词等补充线索竞争，不能只靠七路词组。 建议：保留单词补充及其来源；按独立事件核对数量和覆盖。

**标注外竞争示例**：164（“on luxury items”〔8 条，最佳第 1〕），不预判其是否无关：I'd love to get that expense tracker template. And yeah, I'd say I splurge on luxury items every few months, usually when I'm feeling stressed or celebratory. I don't really set a budget beforehand, which is probably a bad habit.

**旧记录**（非本版）：20261217/on 缺分；20261217/off 对；20261220/on 错。本版最终召回、回答及判分均未实测。

## 370a8ff4 · 时间 · 时间判分

**问题**（2023/10/15 (Sun) 17:53）：How many weeks had passed since I recovered from the flu when I went on my 10th jog outdoors?

**参考**：15

**怎样答、有何陷阱**：参考值冲突：1月19日流感痊愈，4月10日第十次户外慢跑，实际相隔81天即11周4天，连首尾也只有82天；两条原话不支持参考的15周。 给出事件锚点及正确日期、顺序或间隔；数量容差不替代正确时点。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L99) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/370a8ff4.json) · 188（用户，2023/01/19 (Thu) 10:47）：“recovered from the flu”〔2 条，最佳第 2〕；394（用户，2023/04/10 (Mon) 20:58）：“i went on my 10th jog outdoors”〔1 条，最佳第 1〕。历史 498 条，估算近期从 449 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。近期范围外的每条核对消息都至少有一种词组匹配的估算名次在前 16，仍需通过融合、逐条判定和摘录。 建议：绑定原会话日期后核算端点。

**标注外竞争示例**：198（“recovered from the flu”〔2 条，最佳第 2〕），不预判其是否无关：I'm excited to play some of these beach games and activities with my cousins. Since I just recovered from the flu, I'll make sure to take it easy … elf, especially in the sun. Do you have any recommendations for healthy snacks that I can bring to the beach to keep my energy up?

**旧记录**（非本版）：20261217/on 缺分；20261217/off 错；20261220/on 无行。本版最终召回、回答及判分均未实测。

## 37d43f65 · 用户 · 普通判分

**问题**（2023/05/30 (Tue) 17:03）：How much RAM did I upgrade my laptop to?

**参考**：16GB

**怎样答、有何陷阱**：戴尔笔记本内存升级后总量为 16 GB，并非加装了 16 GB；同段 6–7 和 4–5 是电池续航小时数。 答出完整事实或全部必要步骤，不能只给部分信息。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L100) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/37d43f65.json) · 434（用户，2023/05/28 (Sun) 17:03）：“my laptop”〔2 条，最佳第 3〕。历史 533 条，估算近期从 499 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。近期范围外的每条核对消息都至少有一种词组匹配的估算名次在前 16，仍需通过融合、逐条判定和摘录。 建议：核对主体与所问属性。

**标注外竞争示例**：432（“my laptop”〔2 条，最佳第 1〕），不预判其是否无关：Session Date: 2023/05/28 (Sun) 17:03 I'm having some issues with my laptop's battery life, can you help me troubleshoot the problem? By the way, I recently upgraded my laptop's RAM and it's been a huge performance boost.

**旧记录**（非本版）：20261217/on 对；20261217/off 对；20261220/on 对。本版最终召回、回答及判分均未实测。
