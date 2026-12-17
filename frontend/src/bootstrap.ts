import { apiRoot, initWorkspace } from "./workspace";

document.documentElement.style.setProperty("--workbench-forest", 'url("' + apiRoot + '/design/forest-background")');
initWorkspace().then(() => import("./main")).catch(() => {
  const message = document.createElement("p");
  message.textContent = "无法打开工作台，请检查登录状态和网络后刷新页面。";
  const retry = document.createElement("button");
  retry.textContent = "刷新";
  retry.onclick = () => location.reload();
  document.body.replaceChildren(message, retry);
}).finally(() => { document.body.style.visibility = ""; });
