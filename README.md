# 地方志多媒体引文校勘台

面向使用合成资料的社区书稿编校。接收逐版签发的条目、文字段落和素材引文，提供排版可用、备用素材可用和待核查等结果。所有输入为本地文件。

## 输入

- 来件清单的 sources 记录唯一 id 和清单目录内相对路径 file。
- 来件使用 UTF-8。条目标签 article 有 id、revision、received 和 publisher。后续版的 previous 填前版从开标签到闭标签的原始字节 SHA-256。结构错误退回对应文件，其它清单文件仍可受理。
- 段落标签 passage 有 id 和 lang，只含文本，支持 amp、lt、gt、quot、apos 五种预定义实体。
- 自闭合 cite 声明 passage、半开文字坐标 from 和 to、首选 media、可选 alternate，以及半开媒体时间 start 和 stop。文字坐标按 Unicode 码点计数。来件原始范围按字节计数。
- 素材目录含 book、ownership 和 media。素材登记 id、languages、duration、received、可选 withdrawn 及可用区间 available。窗口允许合并相邻区间。引文需同语种且全程可用。文字声明相互重叠时暂停争议引文。重复来件与冲突正文分别登记。

## 使用

依赖准备好后执行 npm run build，再用 npm run desk -- --help 查看各命令字段。preview 预览，issue 保存不可覆盖的版面审核档，verify 从同一份清单和目录复算。trace 复核具体来件字节，compare 比较两期的条目，explain 展开来件和选材变化。

desk 列出编辑待办和可用引文。bundle 按实际需用素材的 ID 核对文件和可交付容量。同一份素材只占用一次预算。资产清单 assets 每项含 id、file、字节 length、SHA-256 hash。verify-bundle 以同一签发稿和资产清单重算分发清单。

npm test 执行全部测试。npm run acceptance 取合成来件签发两个期次，复验素材选择及原件。

## 排版与巡展

check-pages 校验纸本打样的 panel 和原档中的文章、版次、引文和所选素材。打样文件版本为 gazette-pages/1，带 book、report 摘要及 proofs，每条含 article、revision、passage、from、to、page、panel、medium、checkedAt。对同一签发稿，冲突页、旧版说明和候选素材调换分别登记。

errata 接收 gazette-errata/1 格式的独立纠误通知和编辑复核。只接受与签发档及确切原文相符的通知，不会重写存档。格式字段可在 src/errata.ts 查看。

withdrawal 接收 gazette-withdrawal/1 格式的独立撤回和替换页，也可作为同一文件的 withdrawals、replacements 两栏随 errata 或 exhibit 一并来件。撤回须在截止前实际送达且完整，并须对应签发档中已有的版面引文、同版次，如注明原文还须与原文码点一致；未送达或不完整的撤回只登记，不会释放仍有效的安排。替换页须指向已生效的撤回、不得早于该撤回、由另一组确认，并与撤回坐标一致，同一撤回以较晚确认的替换页为准。check-pages 另报 retained（已印实物保持当时凭证）与 released（未印旧牌释放）；exhibition 与 issue-exhibit 可用 --withdrawals 按同一处理释放路线份额或改用替换页，签发档只追加判断，不改写旧档与旧打样包。

exhibit 使用已验证的打样和媒体文件规划路线。gazette-exhibit/1 路线计划包含 programme、budget 和 routes。路线包含 id、required、pages 及可选 panels，后者逐项列出 page 和必须实际验证的 panel。先处理必需路线，直到整条路线可办才记占用；已选过的文件不重复收费。issue-exhibit、verify-exhibit 和 compare-exhibits 用于签发、复验和比较路线记录。
