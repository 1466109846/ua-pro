# UA PRO 实现接口（开发协作）

用户已确认 UA-PRO-DESIGN.md。以下是实现时各模块固定的内部接口；测试与宿主共用转换入口。

0.3.4测试模型选择：UI优先列出connection.models与同凭据modelCatalogs，默认选中真实已保存模型；infer模式两者为空时查询connections/models，preview不自动联网。主选择器test-model-select，手动test-model为可展开高级选项。后端测试优先显式model→请求body.model→已保存模型→同凭据发现目录；check不要求模型，其他模式仍为空则400且不发生成。模型选择按连接protocol/modelProtocols联动，明确手动协议保留。合成Responses测试body使用数组input、128-token输出上限、store=false和测试专用prompt_cache_key；调用方自定义正文不覆盖。

## Template 数据

```js
{
 schemaVersion:1,id:'builtin.codex',name:'Codex',revision:1,kind:'builtin'|'custom',
 basedOn?:{id,revision},protocols:['responses'],operations:['responses'],
 identity:{detector:'codex-ua'|'claude-ua'|'none',mode:'reference-compatible'|'preserve',session:'reference-stable'|'host'|'preserve'|'off',userAgent:'...',version:'...'},
 headers:[{name,action:'set'|'set-if-missing'|'set-if-empty'|'delete'|'preserve',value?:string,enabled:true,when:'always'|'native'|'third-party',operations?:Operation[]}],
 body:{codexMetadata:false,claudeCompatibility:'third-party-messages'|'off',identityprompt?:string,fastBeta:false,parameters:{defaults:{},overrides:{},remove:[]}},
 limits:{maxBodyBytes:33554432,bodyTimeoutMs:15000,maxMetadataBytes:1048576}
}
```

协议标准值：`anthropic`、`responses`、`chat-completions`、`gemini`。操作：messages,count_tokens,responses,chat/completions,generateContent,streamGenerateContent,countTokens。binding可为`{mode:'auto',resolvedVersions:{responses:{id,revision},anthropic:{id,revision}}}`、`{mode:'template',id,revision}`、`{mode:'passthrough'}`。

## src/ua-transform.mjs

- `builtinTemplates()` 返回 3 个模板 ID 的 4 个完整版本。只读的 `builtin.codex@1`、`builtin.claude-code@1` 和 `builtin.claude-code@2` 与 14 头自定义模板 `custom.claude-vscode-2316@1` 并存。Claude 的客户端版本保存在各自的 `identity.version`。
- `validateTemplate(raw)` →规范化模板，未知键/坏动作/受保护认证头等报错，error.status=400、error.fields安全字段信息。
- `transformRequest({template:null|Template,protocol,operation,input,init={},context={}})` async → `{input,init,summary}`；summary记录templateId/revision/callerIdentity/sourceAvailability/changes:[{path,rule,action}]。不执行fetch，不持久化、不log秘密。template=null是普通转发，无identity/body改写但做transport私有头清理。
- context: `{baseURL,credentialScope,sessionID,requestId,model,now?,platform?,arch?}`；credentialScope是服务端为base/key摘要出的值，不把key放模板。规则变量仅固定白名单。保留Headers实例、原始body/Response边界、AbortSignal。0.3.6 Claude参考兼容模式在缺失时补x-claude-code-session-id，与已完成metadata会话一致；原生已存在头和billing块保持，不伪造官方身份，preserve/off策略不新增。
- final认证由调用方在transform结果之后加，transform必须删除入站认证/framing/x-magpie私有头。仅body实际改写时清digest/encoding；未知压缩body不乱解压。

## src/ua-store.mjs

`createUAStore(path,{io?,now?,uuid?}={})` → async methods:
- `initialize()` 幂等只加缺失内置id/revision和14头custom；不存在创建，坏文件不覆盖。
- `snapshot({secrets=false}={})` → `{schemaVersion:1,generation,templates:[Template带archived?],connections:[Connection]}`。templates每个revision一条；默认隐藏凭据只presence。secrets=true内部使用。
- `saveTemplate({template,expectedRevision?,operationId?})` → `{template,generation}`。新custom id缺失生成；基于baseline原值由UI复制；builtin拒绝；保存新revision不改任何binding；expectedRevision检查。
- `archiveTemplate({id,archived=true})` →结果；已有绑定不失效。
- `removeTemplate({id,revision?})` →结果；builtin或被引用拒绝。
- `saveConnection({connection,expectedRevision?,clearSecrets=[]})` → `{connection,generation}`公开连接；id缺失生成，保存不自动变更现有binding（更新binding用apply）；端点改变不能空key继承；未知字段拒绝。
- `removeConnection({id,expectedRevision?})` →结果。
- `applyBinding({connectionIds,binding,model?,expectedGeneration})` → `{generation,connections}`；原子验证全部，binding固定版本，协议不兼容拒绝；model有值写modelBindings[model]否则connection.binding。连接revision更新。
- `resolveTemplate(snapshot,connection,protocol,model)` exported pure → Template|null；modelBinding优先；auto固定版本；不匹配抛错，missing/corrupt不得回退。

Connection:
```js
{id,name,enabled:true,revision,siteId:'',independent:false,
 baseURL,protocol:'auto'|Protocol,apiPaths:{},modelProtocols:{},models:[],
 auth:{mode:'api-key'|'bearer'|'custom'|'none',key:'',value:'',source:'stored'|'host',provider?:string,account?:string},
 binding:Binding,modelBindings:{},secrets:{key:boolean,value:boolean}}
```

新建或显式重新应用 auto 时，Responses 固定到 `builtin.codex@1`，Messages 固定到 `builtin.claude-code@2`。磁盘中已有连接与模型保留原先固定的修订号。pool与独立站点由宿主适配层解释；store每站点id对应base必须一致，独立site最多8。新建通过`connection.binding`可选初始绑定；编辑已有连接直接带binding只能保持旧值，不暗中应用新版本。原生host connections为source:host，不持久化key/value，从宿主提供字段解析。

## 设置服务与UI HTTP

仅保留UA PRO连接／模板前端 `pro.html/pro.js/pro.css`，根页面固定为UA PRO；旧Claude HTML／JS／CSS已删除，legacy书签只308跳转到pro。NewAPI accounts页面保留，旧profile API仅作为后端兼容，不提供旧编辑器。

全部同原capability/Host/Origin/JSON限制：
- `GET api/pro/state` →公开snapshot加`{runtime:{mode:'standalone'|'host',observed:[]},session,modelCatalogs:{[connectionId]:ModelCatalog}}`。modelCatalogs只回当前连接凭据／实际模型查询目标匹配的24小时内记录；读取不联网。
- `POST api/pro/templates/save` body同saveTemplate
- `POST api/pro/templates/archive` /remove
- `POST api/pro/connections/save` /remove
- `POST api/pro/connections/models` → `{connection,expectedRevision?,clearSecrets?,confirmNetwork:true,operationId}`；先只读prepareConnection合并同目标密钥，再实时查询。返回 `ModelCatalog={models:[{id,name}],count,checkedAt,source:'upstream'|'host-cache'|'management-cache',cached,stale,refreshError?:{code,message}}`。网络故障／HTTP5xx可返回精确凭据作用域历史目录并标记refreshError；取消、401／403、无效响应不回退。读取不修改连接、手填模型、绑定或generation。
- `POST api/pro/bindings/apply` body同applyBinding
- `POST api/pro/routes/apply` → `{connectionId,model,protocol,binding,expectedGeneration,operationId}`。原子更新该模型的modelProtocols与精确modelBindings，其他模型、默认绑定和凭据不变。返回脱敏connection、generation与pending-reload；界面保留所选模型，提示宿主重新获取模型／重载。
- `POST api/pro/test` → `{kind:'preview'|'check'|'infer',connectionId?,template?:Template,templateRef?:{id,revision},templateMode?:'binding'|'auto',apiPath?:string,expectedGeneration?,expectedConnectionRevision?,protocol?,model?,operation?,request?:{headers:{},body:object|string},stream?:boolean,confirmNetwork?:boolean}`。0.3.5 UI默认auto仅选择本次兼容模板；binding与明确模板保持严格，不兼容400。apiPath只覆盖此连接的本次协议根路径，不改保存值；两个expected字段防确认后状态改变。
  preview不联网，无connection时要求protocol和model，可用合成URL；check与infer必须connectionId且confirmNetwork===true；响应统一`{result:{kind,status:'passed'|'failed',templateId?,revision?,protocol,request?:{url,method,headers,body},changes:[],httpStatus?,durationMs?,firstChunkMs?,responseText?,usage?,error?}}`。凭据和自定义secret头不回显。infer结果文本限长，服务器超时/体积上限；绑定完全不变。
- `POST api/pro/migration/preview` 仅返回本机旧Claude配置到新连接/模板的脱敏拟议变更，不写。
- `POST api/pro/migration/apply` 明确请求才复制旧profile为新connection并绑定14头template；不修改或卸载旧插件。
- 每个mutation/test有operationId（UI uuid），服务端inflight及结果去重，可`GET api/pro/operations?id=...`查询。会话关闭后拒绝新操作；未知结果UI锁定直到回读确认。

TestRunner/Provider/Server由主代理实现，转换模块与store模块按上述接口独立；UI不要自行发上游请求或在浏览器存key。

## 共享测试计划（0.3.5）

`lib/ua-protocol.mjs`提供无Node依赖的protocolForModel/siteRoot/apiBase/operationURL，runtime重新导出；浏览器与真实transport共享路径原语。

`lib/ua-test-plan.mjs`提供createTestPlan/createTestSample/validateTestSample。计划包含完整URL、模板、精确revision、解析说明；不含凭据，不联网、不写状态。模板／操作／样例一致性在浏览器与后端均校验，模型检查独立，计数验证自己的响应结构。报告包含connectionId/connectionName/model/testedAt/resolution/diagnostic；UI任一选择／正文变化标记旧结果，不重复显示字段错误。

## 模型发现目录与请求环境（0.3.3）

`createUAModelCatalog(statePath)` 存储于 `${statePath}.models.json`，仅保存模型、来源、时间和64位查询作用域摘要。24小时失效，最多128条目录／每条2048模型／文件4MiB；原子写，坏缓存不覆盖，缓存故障不阻止实时查询。

`lookupUAModels(connection,{catalog,source,allowCached,modelFetchFor,...})` 共用认证／路径／解析／去重；`queryUAModels`始终live-only，`readModelCatalog`始终不联网。scope取实际模型列表URL、最终认证头、凭据来源和host账号引用的SHA256；auto和Responses只有同URL／认证时才共享。换key／站点／认证头／根路径失效。

宿主provider.models用 `AsyncResource.bind` 保存账号网络上下文，内存最多128条，15分钟有效；管理查询／模型检查仅用本次凭据快照的同scope上下文，不持久化代理或key。独立工具不继承宿主上下文。模型查询不持有设置服务写锁，取消后可立即保存草稿；显式生成测试仍无缓存成功回退。
