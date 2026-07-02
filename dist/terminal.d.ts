type SendFn = (msg: Record<string, unknown>) => void;
export declare function createTerminalManager(send: SendFn): {
    open: (cols: number, rows: number, workDir: string) => void;
    write: (data: string) => void;
    resize: (cols: number, rows: number) => void;
    close: () => void;
    reconnect: (cols: number, rows: number) => void;
    cleanup: () => void;
};
export {};
