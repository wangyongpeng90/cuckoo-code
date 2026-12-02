/**
 * [261202-cedcea] 内置模型网关的 provider 契约。
 *
 * 网关只认这一个接口：Capy 与 croli 各自实现，路由与错误写出留在上一层。
 * 依赖只往下走：本文件不依赖 bridge / session / app。
 */

/** 对外暴露的一个模型。id 是调用方会原样传回来的字符串。 */
export interface GatewayModel {
  id: string;
  name: string;
  /** 上下文窗口；上游没公布就是 null，不估算 */
  context: number | null;
  /** 最大输出；同上 */
  output: number | null;
}

/** 后端当前能不能用。not_configured 是正常状态（还没登录），不是错误。 */
export interface BackendStatus {
  state: 'ready' | 'not_configured' | 'error';
  detail: string;
}

export interface ModelBackend {
  readonly id: string;
  listModels(): Promise<GatewayModel[]>;
  status(): BackendStatus;
}
