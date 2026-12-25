import { context } from 'esbuild';
import { once } from 'node:events';
import { Agent, createServer, request as forward } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createAssistant } from './assistant.ts';
import type { AssistantCommands } from './assistant.ts';

export interface EditorServer { readonly url: string; close(): Promise<void> }
/** esbuild serves the files; this server passes requests on to it and answers the assistant's itself. */
export async function startEditorServer(port = 0,commands?: AssistantCommands): Promise<EditorServer> {
  const build = await context({entryPoints:{editor:'src/editor/main.ts','export-worker':'src/editor/export-worker.ts'},
    bundle:true,format:'esm',target:'es2023',outdir:'.proof',sourcemap:true,logLevel:'warning'});
  try {
    const files = await build.serve({host:'127.0.0.1',servedir:'.'});
    const assistant = createAssistant(commands),agent = new Agent({keepAlive:true});
    const server = createServer((request,response) => {
      if (assistant.handle(request,response)) return;
      const upstream = forward({agent,host:'127.0.0.1',port:files.port,method:request.method,path:request.url,
        headers:{...request.headers,host:`127.0.0.1:${files.port}`}},result => {
        response.writeHead(result.statusCode!,result.headers); result.pipe(response);
      });
      upstream.on('error',() => { if (response.headersSent) response.destroy(); else response.writeHead(502).end(); });
      response.on('close',() => { if (!response.writableFinished) upstream.destroy(); });
      request.pipe(upstream);
    });
    server.listen(port,'127.0.0.1');
    await once(server,'listening');
    return {url:`http://127.0.0.1:${(server.address() as AddressInfo).port}/editor/`,close:async () => {
      assistant.close();
      const closed = once(server,'close');
      server.close(); server.closeAllConnections(); agent.destroy();
      await closed; await build.dispose();
    }};
  } catch (error) { await build.dispose(); throw error; }
}
if (import.meta.main) {
  const server = await startEditorServer(2137);
  console.log('Rigleaf editor: '+server.url);
  const close = () => { void server.close().then(() => process.exit(0)); };
  process.once('SIGINT',close);
  process.once('SIGTERM',close);
}
