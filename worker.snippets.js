// src/worker.snippets.js
// This version is designed for Cloudflare Snippets and does not use environment variables.
// Configuration is hardcoded.

import {connect} from "cloudflare:sockets";

export default {
    async fetch(request) {
        try {
            const config = getConfig();
            const upgradeHeader = request.headers.get("Upgrade");

            if (upgradeHeader === "websocket") {
                return await handleWS(request, config);
            } else {
                return handleHttp(request);
            }
        } catch (err) {
            console.error("Error in fetch handler:", err);
            return new Response(err.toString(), {status: 500});
        }
    }
};

function getConfig() {
    return {
        SECEY: '46dbe56f041ba0f777bad3759e97bc71da13b9ed621d771a897b56d7',
        SECIP: '',
    };
}

function handleHttp(request) {
    const url = new URL(request.url);
    switch (url.pathname) {
        default:
            return new Response("Not found", {status: 404});
    }
}

async function handleWS(request, config) {
    const webSocketPair = new WebSocketPair();
    const [client, webSocket] = Object.values(webSocketPair);
    webSocket.accept();

    let connectionId = "";
    const log = (info, event) => {
        console.log(`[${connectionId}] ${info}`, event || "");
    };

    const earlyDataHeader = request.headers.get("sec-websocket-protocol") || "";
    const readableWebSocketStream = createReadableWebSocketStream(webSocket, earlyDataHeader, log);
    const remoteSocketWrapper = {value: null};

    readableWebSocketStream.pipeTo(new WritableStream({
        async write(chunk) {
            if (remoteSocketWrapper.value) {
                const writer = remoteSocketWrapper.value.writable.getWriter();
                await writer.write(chunk);
                writer.releaseLock();
                return;
            }

            const {
                hasError,
                message,
                portRemote = 443,
                addressRemote = "",
                rawClientData
            } = parseHeader(config, chunk);

            if (hasError) {
                throw new Error(message);
            }

            connectionId = `${addressRemote}:${portRemote}--${Math.random().toString(36).substring(2, 8)}`;
            log("Connection established");

            await handleTCP(remoteSocketWrapper, {
                addressRemote,
                portRemote,
                rawClientData,
                webSocket,
                log,
                request: chunk,
                SECIP: config.SECIP,
            });
        },
        close: () => log("WebSocket stream closed"),
        abort: (reason) => log("WebSocket stream aborted", reason),
    })).catch((err) => {
        log("WebSocket stream pipeTo error", err);
        closeWS(webSocket);
    });

    return new Response(null, {
        status: 101,
        webSocket: client,
    });
}

function parseHeader(config, buffer) {
    const view = new DataView(buffer);
    const passwordEndIndex = 56;

    if (buffer.byteLength < passwordEndIndex + 2) {
        return {hasError: true, message: "Invalid header length"};
    }

    const password = new TextDecoder().decode(buffer.slice(0, passwordEndIndex));
    if (password !== config.SECEY) {
        return {hasError: true, message: "Invalid password"};
    }

    // Check for CRLF
    if (view.getUint16(passwordEndIndex) !== 0x0d0a) {
        return {hasError: true, message: "Invalid header format (missing CR LF)"};
    }

    const requestDataIndex = passwordEndIndex + 2;
    const cmd = view.getUint8(requestDataIndex);
    if (cmd !== 1) {
        return {hasError: true, message: "Unsupported command, only TCP (CONNECT) is allowed"};
    }

    const {address, addressLength, atype} = parseAddress(buffer.slice(requestDataIndex + 1));
    if (!address) {
        return {hasError: true, message: `Invalid addressType: ${atype}`};
    }

    const portIndex = requestDataIndex + 1 + addressLength + 1;
    const portRemote = new DataView(buffer).getUint16(portIndex);
    const rawClientDataIndex = portIndex + 2;

    return {
        hasError: false,
        addressRemote: address,
        portRemote,
        rawClientData: buffer.slice(rawClientDataIndex)
    };
}

function parseAddress(buffer) {
    const view = new DataView(buffer);
    const atype = view.getUint8(0);
    let address = "";
    let addressLength = 0;

    switch (atype) {
        case 1:
            addressLength = 4;
            address = Array.from(new Uint8Array(buffer.slice(1, 1 + addressLength))).join(".");
            break;
        case 3:
            addressLength = view.getUint8(1);
            address = new TextDecoder().decode(buffer.slice(2, 2 + addressLength));
            addressLength += 1; // Include the length byte
            break;
        case 4:
            addressLength = 16;
            const ipv6 = [];
            for (let i = 0; i < 8; i++) {
                ipv6.push(view.getUint16(1 + i * 2).toString(16));
            }
            address = ipv6.join(":");
            break;
    }

    return {address, addressLength, atype};
}


async function handleTCP(remoteSocketWrapper, options) {
    const {addressRemote, portRemote, rawClientData, webSocket, log, request, SECIP} = options;

    const connectDirectly = async () => {
        log(`Connecting directly to ${addressRemote}:${portRemote}`);
        const tcpSocket = await connectAndWrite(addressRemote, portRemote, rawClientData);
        pipeSocketToWS(tcpSocket, webSocket, () => connectFallback(), log);
    };

    const connectFallback = async () => {
        if (!SECIP) {
            log("No fallback configured. Cannot fall back.");
            return;
        }
        const [hostname, portStr] = SECIP.split(":");
        const port = parseInt(portStr) || 443;
        log(`Connecting fallback to ${hostname}:${port}`);

        const tlsSocket = connect({hostname, port}, {secureTransport: "on"});
        remoteSocketWrapper.value = tlsSocket;

        const writer = tlsSocket.writable.getWriter();
        await writer.write(request);
        writer.releaseLock();

        pipeSocketToWS(tlsSocket, webSocket, null, log);
    };

    const connectAndWrite = async (address, port, data) => {
        const socket = connect({hostname: address, port});
        remoteSocketWrapper.value = socket;
        log(`Connected to ${address}:${port}`);
        const writer = socket.writable.getWriter();
        await writer.write(data);
        writer.releaseLock();
        return socket;
    };

    try {
        await connectDirectly();
    } catch (error) {
        log(`Direct connection failed: ${error.message}. Falling back to fallback.`);
        try {
            await connectFallback();
        } catch (fallbackError) {
            log(`Fallback connection failed: ${fallbackError.message}.`);
            closeWS(webSocket);
        }
    }
}

function createReadableWebSocketStream(webSocket, earlyDataHeader, log) {
    let isCancelled = false;
    return new ReadableStream({
        start(controller) {
            webSocket.addEventListener("message", (event) => {
                if (isCancelled) return;
                controller.enqueue(event.data);
            });
            webSocket.addEventListener("close", () => {
                if (isCancelled) return;
                controller.close();
            });
            webSocket.addEventListener("error", (err) => {
                log("WebSocket error", err);
                controller.error(err);
            });

            const {earlyData, error} = b64ToBS(earlyDataHeader);
            if (error) {
                controller.error(error);
            } else if (earlyData) {
                controller.enqueue(earlyData);
            }
        },
        cancel(reason) {
            log("ReadableStream cancelled", reason);
            isCancelled = true;
            closeWS(webSocket);
        }
    });
}

async function pipeSocketToWS(remoteSocket, webSocket, onNoDataCallback, log) {
    let hasReceivedData = false;
    try {
        await remoteSocket.readable.pipeTo(new WritableStream({
            write(chunk) {
                hasReceivedData = true;
                if (webSocket.readyState !== 1) {
                    throw new Error("WebSocket is not open");
                }
                webSocket.send(chunk);
            },
            close: () => log("Remote socket readable stream closed"),
            abort: (reason) => log("Remote socket readable stream aborted", reason),
        }));
    } catch (error) {
        log("Error piping remote socket to WebSocket", error);
        closeWS(webSocket);
    }

    if (!hasReceivedData && onNoDataCallback) {
        log("No data received from initial connection, invoking callback.");
        onNoDataCallback();
    }
}

function b64ToBS(b64Str) {
    if (!b64Str) {
        return {error: null, earlyData: null};
    }
    try {
        const binaryStr = atob(b64Str.replace(/-/g, "+").replace(/_/g, "/"));
        const buffer = new Uint8Array(binaryStr.length);
        for (let i = 0; i < binaryStr.length; i++) {
            buffer[i] = binaryStr.charCodeAt(i);
        }
        return {earlyData: buffer.buffer, error: null};
    } catch (error) {
        return {error, earlyData: null};
    }
}

function closeWS(socket) {
    try {
        if (socket.readyState === 1 || socket.readyState === 2) {
            socket.close();
        }
    } catch (error) {
        console.error("Error closing WebSocket:", error);
    }
}
