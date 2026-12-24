import { ensureSandbox } from "./test-sandbox.mjs";
import { installNotifyDouble } from "./isolate-notify.mjs";

ensureSandbox();
installNotifyDouble();
