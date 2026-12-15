// Editable source embedded in client.js by scripts/build-client.mjs.
// Preserve native controls and their handlers; associate each field with its row.
function associateConfigControl(node, labelId, hintId) {
  if (node === null || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map((child) => associateConfigControl(child, labelId, hintId));
  const props = node.props ?? {};
  const isInput = ["input", "select", "textarea"].includes(node.type);
  const isToggle = node.type === "button" && Object.hasOwn(props, "aria-pressed");
  // 控件自己带了可访问名（aria-label / aria-labelledby，例如勾选列表里每个
  // checkbox 各自的名字）时保留它；否则同一行里的多个控件会共享同一个
  // aria-labelledby —— 读屏器把每个 checkbox 都念成「关键/攻坚任务 · 模型组」，
  // 用户根本分不清自己在勾哪个模型。
  const ownName = Object.hasOwn(props, "aria-label") || Object.hasOwn(props, "aria-labelledby");
  const associated = (isInput || isToggle) && !ownName ? {
    "aria-labelledby": labelId,
    ...(hintId && !Object.hasOwn(props, "aria-describedby") ? { "aria-describedby": hintId } : {}),
  } : {};
  // React elements use props.children; the test renderer retains children separately.
  const rawChildren = props.children ?? node.children;
  const children = rawChildren === undefined ? [] : (Array.isArray(rawChildren) ? rawChildren : [rawChildren]);
  return h(node.type, { ...props, ...associated },
    ...children.map((child) => associateConfigControl(child, labelId, hintId)));
}

function configRow(title, hint, control, key, note, beforeHint) {
  const labelId = `de-cfg-field-${key}`;
  const hintId = hint == null ? undefined : `${labelId}-hint`;
  return h("div", { className: "de-cfg__row", "data-field": key, style: S.rowLine, key },
    h("div", { className: "de-cfg__text", style: S.rowText },
      h("div", { id: labelId, className: "de-cfg__label", style: S.rowTitle }, title),
      associateConfigControl(beforeHint, labelId, hintId),
      hintId ? h("div", { id: hintId, className: "de-cfg__hint", style: S.rowHint }, hint) : null,
      note == null ? null : h("div", { className: "de-cfg__note", style: S.rowNote }, note)),
    h("div", { className: "de-cfg__control" }, associateConfigControl(control, labelId, hintId)));
}

/**
 * 把一棵配置行子树整体锁上（DEC-103）：递归给每个可交互控件加 `disabled`。
 *
 * 为什么在渲染边界做一次遍历，而不是在每个控件的 props 里各写一遍：
 * 「使用免费模型」锁住的是**一整块**本地配置（provider / 模型 / key / 存储位置 /
 * custom 字段 / 测试端点），这些行散落在两个分片里。逐个手写
 * `disabled: locked || …` 时，以后往这块里加一个新控件就必然漏——漏掉的那个
 * 仍然可点，正是这次要消除的误导。与 `associateConfigControl` 同一套路：
 * 走一遍树，只认控件类型。
 *
 * 为什么不靠 `pointer-events: none`：那只是鼠标层。Tab 键仍会走到输入框，
 * 方向键仍能改 select 的值，读屏器也仍会把它读成可操作控件。禁用必须落在
 * `disabled` 属性上。
 *
 * 只加不免：已有的 `disabled`（例如 busy 中）保持原样；非控件节点原样返回。
 */
function lockConfigControls(node) {
  if (node === null || node === undefined || node === false) return node;
  if (Array.isArray(node)) return node.map((child) => lockConfigControls(child));
  if (typeof node !== "object") return node;
  const props = node.props ?? {};
  const isControl = ["input", "select", "textarea", "button"].includes(node.type);
  const rawChildren = props.children ?? node.children;
  const children = rawChildren === undefined ? [] : Array.isArray(rawChildren) ? rawChildren : [rawChildren];
  return h(
    node.type,
    isControl ? { ...props, disabled: true } : { ...props },
    ...children.map((child) => lockConfigControls(child)),
  );
}

/**
 * 本地手动配置那一整块（DEC-103）：锁上时加一层说明 + 递归禁用 + 灰化。
 *
 * 为什么要有这一层容器，而不是逐个行加锁：
 *
 *   - **视觉上必须是一块**。灰化一个区域和灰化十二个互不相干的行是两种
 *     说法；用户要一眼看出「这十二行现在都不作数」，而不是逐个去试哪个
 *     还能点。
 *   - **说明要跟着这一块走**。只禁用不说话，用户会以为界面坏了；
 *     只有说明没有禁用，则是「说了但不拦」——本插件最忌讳的那一类偏差。
 *
 * 为什么说明是 `role="status"` 而不是纯文本：它是**状态**（因为某个开关，
 * 这一块现在不生效），状态变化时读屏器应该播报，而不是要用户自己扫过去。
 *
 * @param items - 这一块里的配置行（`configRow` 的产物）。
 * @param options - `{ locked }`：`locked === true` 时才禁用与灰化。
 */
function localConfigBlock(items, options) {
  const locked = options?.locked === true;
  const body = locked ? items.map((item) => lockConfigControls(item)) : items;
  return h(
    "div",
    {
      className: locked ? "de-cfg__local de-cfg__local--locked" : "de-cfg__local",
      "data-locked": locked ? "true" : "false",
      // 容器自己不是控件，`aria-disabled` 只是给读屏/辅助技术的区域级提示；
      // 真正拦住键盘与鼠标的是每个控件上的 `disabled`（见 lockConfigControls）。
      ...(locked ? { "aria-disabled": "true" } : {}),
    },
    locked
      ? h(
          "div",
          {
            className: "de-cfg__local-lock",
            role: "status",
            // 文案说清「为什么不能改」与「怎么改」，缺一句都会变成死路。
            key: "lock",
          },
          t("使用免费模型时，下面的本地配置不生效；关掉上面的开关即可编辑"),
        )
      : null,
    ...body,
  );
}
