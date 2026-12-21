import { afterEach, describe, expect, it, vi } from "bun:test";
import { LiveSessionController } from "@oh-my-pi/pi-coding-agent/live/controller";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { LiveCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/live-command-controller";
import { createModeTerminal, pressKey } from "../../helpers/mode-terminal";
import { nativeShell } from "../../helpers/native-shell";
import { createInputContext } from "../../helpers/tcodingagen16";

/** Real frame, composer, input controller and renderers; only the agent and live transport are offline. */
function fixture(streaming = false) {
	const term = createModeTerminal({ columns: 100, rows: 30 });
	const { shell, composer } = term.frame;
	// AppFrame.start sets this before starting its host; nativeShell starts the shell directly.
	shell.setHome(composer.field);
	const t = createInputContext({
		ctx: {
			shell,
			composer,
			interceptInput: shell.interceptInput.bind(shell),
			addGlobalKeyHandler: shell.addGlobalKeyHandler.bind(shell),
			extractAssistantText: () => "",
			handleLiveCommand: () => live.handleCommand(),
		},
		session: { isStreaming: streaming },
	});
	const stop = vi.fn(async () => {});
	const mute = vi.fn();
	const live = new LiveCommandController(t.ctx, options => {
		const session = new LiveSessionController(options);
		vi.spyOn(session, "start").mockImplementation(async () => options.callbacks.onPhase("listening"));
		vi.spyOn(session, "stop").mockImplementation(stop);
		vi.spyOn(session, "toggleMute").mockImplementation(mute);
		return session;
	});
	const input = new InputController(t.ctx);
	input.setupKeyHandlers();
	input.setupEditorSubmitHandler();
	return { term, shell, composer, live, input, stop, mute, t };
}

afterEach(() => vi.restoreAllMocks());

describe("live call with the core composer", () => {
	it.each([false, true])("paints both surfaces and sends ordinary typed steering (streaming: %p)", async streaming => {
		const f = fixture(streaming);
		try {
			await f.term.start();
			f.composer.setText("keep draft");
			await f.live.handleCommand();
			await f.term.waitFor(
				rows => rows.some(row => row.includes("F6 controls")) && rows.some(row => row.includes("keep draft")),
			);
			expect(f.shell.focused()).toBe(f.composer.field);
			f.term.type(" i o");
			await f.term.waitFor(rows => rows.some(row => row.includes("keep draft i o")));
			expect(f.composer.text()).toBe("keep draft i o");
			expect(f.mute).not.toHaveBeenCalled();
			expect(f.shell.overlays.open()).toBe(false);
			f.term.press("enter");
			await f.term.settle();
			expect(f.t.session.prompt).toHaveBeenCalledWith(
				"keep draft i o",
				expect.objectContaining({ streamingBehavior: "steer" }),
			);
			expect(f.t.session.abort).not.toHaveBeenCalled();
			expect(f.composer.text()).toBe("");
			expect(f.live.active).toBe(true);
			f.term.type("next draft");
			await f.term.waitFor(rows => rows.some(row => row.includes("next draft")));
			f.term.press("ctrl+l");
			await f.term.settle();
			expect(f.live.active).toBe(false);
			expect(f.composer.text()).toBe("next draft");
			expect(f.shell.focused()).toBe(f.composer.field);
			expect(f.term.screen().join("\n")).not.toContain("F6 controls");
		} finally {
			await f.live.stop();
			await f.shell.stop();
			f.term.dispose();
		}
	});

	it("keeps composer Escape and Ctrl+C local, then focuses mute controls explicitly and returns to typing", async () => {
		const f = fixture();
		try {
			await f.term.start();
			await f.live.handleCommand();
			f.composer.setText("draft");
			pressKey(f.shell, "escape");
			pressKey(f.shell, "ctrl+c");
			expect(f.stop).not.toHaveBeenCalled();
			expect(f.live.active).toBe(true);
			f.composer.setText("retained draft");
			pressKey(f.shell, "f6");
			expect(f.shell.focused()?.props().role).toBe("omp.app.live");
			pressKey(f.shell, "space");
			expect(f.mute).toHaveBeenCalledTimes(1);
			pressKey(f.shell, "i");
			pressKey(f.shell, "o");
			expect(f.t.fn.showStatus).toHaveBeenCalledTimes(2);
			expect(f.composer.text()).toBe("retained draft");
			pressKey(f.shell, "tab");
			expect(f.shell.focused()).toBe(f.composer.field);
			expect(f.live.active).toBe(true);
			f.t.setKeys({ "app.live.toggle": ["ctrl+g"] });
			pressKey(f.shell, "ctrl+g");
			await f.term.settle();
			expect(f.live.active).toBe(false);
			expect(f.composer.text()).toBe("retained draft");
		} finally {
			await f.live.stop();
			await f.shell.stop();
			f.term.dispose();
		}
	});

	it("stops through an ordinary /live submission", async () => {
		const f = fixture();
		try {
			await f.term.start();
			await f.live.handleCommand();
			f.term.type("/live");
			f.term.press("enter");
			await f.term.settle();
			expect(f.live.active).toBe(false);
			expect(f.t.session.prompt).not.toHaveBeenCalled();
			expect(f.shell.focused()).toBe(f.composer.field);
		} finally {
			await f.live.stop();
			await f.shell.stop();
			f.term.dispose();
		}
	});

	it("keeps the native composer unfolded beside the card and focuses controls only on request", async () => {
		const f = fixture();
		try {
			await using ui = await nativeShell(f.shell);
			f.composer.setText("native draft");
			await f.live.handleCommand();
			const card = ui.node("card");
			expect(card.p).toMatchObject({ role: "omp.app.live", actions: { click: "focus" } });
			expect(ui.surface().focus).toBe(ui.node("editor").id);
			expect(ui.surface().layer).toEqual([]);
			expect(ui.surface().dock.map(node => node.id)).toContain(card.id);
			expect(ui.node("editor").p).toMatchObject({ text: "native draft" });
			ui.send({ ev: "action", sf: ui.sf, id: card.id, act: "focus" });
			expect(f.shell.focused()?.props().role).toBe("omp.app.live");
			pressKey(f.shell, "f6");
			expect(f.shell.focused()).toBe(f.composer.field);
			expect(f.composer.text()).toBe("native draft");
			await f.live.stop();
			expect(f.shell.dock.slot("live").occupied()).toBe(false);
		} finally {
			await f.live.stop();
			f.term.dispose();
		}
	});
});
