// Main's question before the embedded server listens beyond this computer. Always an OS dialog: a yes opens a network
// port, so the page must never be able to answer it. Plain text in the app's two languages.
import type { RemoteBind } from "@postapad/core";

export interface RemoteQuestion {
  readonly message: string;
  readonly detail: string;
  /** [yes, no]; no is the default and the Escape answer. */
  readonly buttons: string[];
}

export function remoteQuestion(bind: RemoteBind, port: number, lang: "en" | "ko"): RemoteQuestion {
  const p = String(port);
  if (lang === "ko") {
    const where =
      bind === "tailscale"
        ? `이 컴퓨터의 Tailscale 주소에서 포트 ${p}로 연결을 받습니다. 같은 tailnet의 기기가 이 컴퓨터에 연결할 수 있습니다.`
        : `이 컴퓨터가 연결된 모든 네트워크에서 포트 ${p}로 연결을 받습니다. 이 컴퓨터에 닿을 수 있는 누구나 연결을 시도할 수 있습니다.`;
    return {
      message:
        bind === "tailscale"
          ? "Tailscale 네트워크의 기기가 이 보관함에 연결하도록 할까요?"
          : "다른 기기가 네트워크로 이 보관함에 연결하도록 할까요?",
      detail: [
        where,
        "초대한 기기만 보관함을 열 수 있고, 연결은 모두 암호화됩니다. 웹 앱은 이 컴퓨터가 아닌 주소에는 HTTPS로만 연결하므로, 앞에 HTTPS(예: 리버스 프록시)가 필요합니다. 'tailscale serve'를 쓰면 '이 컴퓨터만'으로도 충분합니다.",
        "운영체제가 방화벽에서 연결을 허용할지 물을 수 있습니다.",
      ].join("\n\n"),
      buttons: ["연결 허용", "취소"],
    };
  }
  const where =
    bind === "tailscale"
      ? `Postapad will accept connections on port ${p} at this computer's Tailscale address. Devices in your tailnet can reach it.`
      : `Postapad will accept connections on port ${p} on every network this computer is connected to. Anyone who can reach this computer can try to connect.`;
  return {
    message:
      bind === "tailscale"
        ? "Let devices on your Tailscale network connect to this vault?"
        : "Let other devices connect to this vault over the network?",
    detail: [
      where,
      "Only devices you invite can open the vault, and every connection is encrypted. The web app connects to addresses other than this computer only over HTTPS, so it needs HTTPS in front (for example a reverse proxy). With 'tailscale serve', 'This computer only' is enough.",
      "Your system may ask whether to allow the connection in its firewall.",
    ].join("\n\n"),
    buttons: ["Allow connections", "Cancel"],
  };
}
