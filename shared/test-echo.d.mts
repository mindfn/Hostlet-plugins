export declare const echoAdapterDir: string;
export declare function installEchoAdapter(host: { runtime: { get(name: 'entry'): { invoke(name: string, args: object): Promise<unknown> } } }): Promise<void>;
