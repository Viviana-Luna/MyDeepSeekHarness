/** MyDSH 本地 Connection 注册与分发；独立 HTTP 通道与网络准入明确拒绝。 */
import { Context, Service } from '@deepseek-ai/cordis';
import type { PeerScope, Principal } from '@deepseek-ai/dsh-typert-protocol';
import type { ConnectionInteractions } from './connect-protocol.ts';
import type { ConnectionAuthentication } from './authentication.ts';
import type { PeerAdmission, ConnectionFetchHandler, HostConnectionFetch, ConnectionTrustRequest, HostConnectionHandle, HostConnectionRpc } from './rpc.ts';
declare module '@deepseek-ai/cordis' {
    interface Context {
        /** Host Connection transport and RPC registrations. */
        connection: HostConnectionHandle;
    }
}
/** Host Connection service whose channel registrations belong to the caller fiber. */
export declare class HostConnectionService extends Service implements HostConnectionHandle {
    /** Connection-owned Peer for trusted in-process callers, not network authentication. */
    readonly browserPeer: PeerScope;
    readonly authentication: ConnectionAuthentication;
    private disposed;
    private readonly interceptors;
    private readonly fetchRoutes;
    readonly allowsRemoteAuthorities: boolean;
    /**
     * Provide the Host half for MyDSH in-process IPC transport.
     * @param ctx - owning Connection plugin context.
     * @param trustedHosts - kept for signature compatibility; network admission is disabled in MyDSH.
     */
    constructor(ctx: Context, trustedHosts?: readonly string[]);
    /** Generic channel registry scoped to the Context reading this service. */
    get rpc(): HostConnectionRpc;
    /** Exact Fetch-route registry scoped to the Context reading this service. */
    get fetch(): HostConnectionFetch;
    /** MyDSH 不提供 HTTP 网络接入；保留接口并默认拒绝外部网络请求。 */
    admit(_request: ConnectionTrustRequest): PeerAdmission;
    /** Create one in-process Peer owned by the Context that read this service. */
    createPeer(options: {
        readonly principal: Principal;
        readonly interactions?: ConnectionInteractions;
    }): PeerScope;
    /**
     * Compose one shared-channel Fetch handler from exact routes and its interceptor.
     * @param channel - shared channel mounted by Connection.
     * @returns Fetch handler that selects one owner or returns 404.
     */
    createSharedFetchHandler(channel: '/api'): ConnectionFetchHandler;
    private registerFetchRoute;
    /** 非共享 RPC 通道在上游依赖 HTTP 监听，MyDSH 必须明确拒绝。 */
    private register;
    private registerInterceptor;
}
