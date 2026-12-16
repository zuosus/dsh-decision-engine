/**
 * 测试禁网预载钩子（`node --import ./test/support/offline.mjs --test test/`）。
 *
 * 真正的实现在 lib/test-net-guard.js：把未登记的 globalThis.fetch 直接抛错，
 * 本地回环放行；业务模块（lib/index.js）也会自动导入它，所以 DSH 里直接敲
 * `node --test test/` 同样受到保护，不依赖是否记得加 --import。
 *
 * 不要删除本文件：package.json 的 test / verify 脚本引用了它。
 */
import { installTestNetGuard, offlineAllow } from "../../lib/test-net-guard.js";

installTestNetGuard({ force: true });
globalThis.offlineAllow = offlineAllow;
