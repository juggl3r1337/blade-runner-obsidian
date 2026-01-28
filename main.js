'use strict';

var obsidian = require('obsidian');
var child_process = require('child_process');
var os = require('os');
var path = require('path');
var fs = require('fs/promises');
var crypto = require('crypto');

function _interopNamespaceDefault(e) {
    var n = Object.create(null);
    if (e) {
        Object.keys(e).forEach(function (k) {
            if (k !== 'default') {
                var d = Object.getOwnPropertyDescriptor(e, k);
                Object.defineProperty(n, k, d.get ? d : {
                    enumerable: true,
                    get: function () { return e[k]; }
                });
            }
        });
    }
    n.default = e;
    return Object.freeze(n);
}

var os__namespace = /*#__PURE__*/_interopNamespaceDefault(os);
var path__namespace = /*#__PURE__*/_interopNamespaceDefault(path);
var fs__namespace = /*#__PURE__*/_interopNamespaceDefault(fs);

const DEFAULT_SETTINGS = {
    runHotkey: 'Ctrl+Enter',
    pasteHotkey: 'Ctrl+Shift+V',
    largeOutputLineLimit: 100,
    zellijSessionName: '',
};
class BladeRunnerPlugin extends obsidian.Plugin {
    constructor() {
        super(...arguments);
        this.outputBuffer = '';
        this.isRunning = false;
    }
    async onload() {
        await this.loadSettings();
        this.addSettingTab(new BladeRunnerSettingTab(this.app, this));
        this.addCommand({
            id: 'run-command-in-zellij',
            name: 'Run Command and Capture',
            editorCallback: (editor, view) => {
                const command = editor.getLine(editor.getCursor().line);
                let targetTab;
                let targetPane;
                let isValidBlock = false;
                // @ts-ignore - access CM6 view directly
                view.editor.cm;
                const cursorLine = editor.getCursor().line;
                const commandLanguages = ['blade-bash', 'blade-powershell'];
                // Robust Text-Based Scan: Walk upwards to find the code block header
                for (let i = cursorLine; i >= 0; i--) {
                    const lineText = editor.getLine(i);
                    if (lineText.trim().startsWith('```')) {
                        const langMatch = lineText.trim().match(/^```\s*(\S+)/);
                        if (langMatch) {
                            const lang = langMatch[1].toLowerCase();
                            console.log("Blade Runner: Found potential header", { line: i, text: lineText, lang });
                            if (commandLanguages.includes(lang)) {
                                const metadata = parseMetadata(lineText);
                                targetTab = metadata.tab;
                                targetPane = metadata.pane;
                                isValidBlock = true;
                                console.log("Blade Runner: Valid targeted block found", { targetTab, targetPane });
                            }
                            else {
                                console.log("Blade Runner: Block language not supported", lang);
                            }
                        }
                        else {
                            console.log("Blade Runner: Found backticks but no language (closing tag or empty)", lineText);
                        }
                        // Once we hit any backticks going up, that's the boundary. Stop searching.
                        break;
                    }
                }
                if (!isValidBlock || !targetTab || !targetPane) {
                    console.warn("Blade Runner: Block validation failed", { isValidBlock, targetTab, targetPane });
                    new obsidian.Notice("Blade Runner: Cursor must be inside a targeted code block with BOTH tab=\"...\" AND pane=\"...\"");
                    return;
                }
                this.runCommandAndCapture(command, undefined, targetTab, targetPane);
            },
        });
        this.addCommand({
            id: 'paste-from-buffer',
            name: 'Paste from Capture Buffer',
            editorCallback: (editor) => {
                this.pasteFromBuffer(editor);
            },
        });
    }
    async runCommandAndCapture(command, view, targetTab, targetPane) {
        if (this.isRunning) {
            new obsidian.Notice("A command is already running.");
            return;
        }
        if (!command || command.trim() === '')
            return;
        this.isRunning = true;
        const tempFilePath = path__namespace.join(os__namespace.tmpdir(), `br-output-${crypto.randomBytes(8).toString('hex')}.log`);
        let zellijCmdPrefix = 'zellij';
        if (this.settings.zellijSessionName) {
            zellijCmdPrefix += ` --session ${this.settings.zellijSessionName}`;
        }
        // ALWAYS use the pipe mechanism
        const payload = JSON.stringify({
            tab: targetTab || null,
            pane: targetPane || null,
            command: command
        });
        console.log("Blade Runner: Sending Payload", payload);
        const escapedPayload = payload.replace(/'/g, "'\"'\"'");
        const pipeCommand = `${zellijCmdPrefix} pipe --name blade-runner -- '${escapedPayload}' < /dev/null`;
        const dumpCommand = `${zellijCmdPrefix} action dump-screen "${tempFilePath}"`;
        console.log("Blade Runner: Step 1 - Pipe Command", pipeCommand);
        child_process.exec(pipeCommand, { timeout: 2000 }, async (error, stdout, stderr) => {
            if (error && !error.killed) {
                console.error("Blade Runner: Pipe Step Failed", {
                    message: error.message,
                    code: error.code,
                    stdout,
                    stderr
                });
                this.isRunning = false;
                return;
            }
            if (error && error.killed) {
                console.log("Blade Runner: Pipe timed out (2s) - this is expected if CLI stays open. Continuing to dump...");
            }
            else {
                console.log("Blade Runner: Pipe Step Success", { stdout, stderr });
            }
            // Step 2: Wait
            setTimeout(() => {
                console.log("Blade Runner: Step 2 - Dump Command", dumpCommand);
                child_process.exec(dumpCommand, { timeout: 5000 }, async (error, stdout, stderr) => {
                    if (error) {
                        console.error("Blade Runner: Dump Step Failed", {
                            message: error.message,
                            stdout,
                            stderr
                        });
                        new obsidian.Notice(`Zellij Dump Error: ${error.message}`);
                        this.isRunning = false;
                        return;
                    }
                    console.log("Blade Runner: Dump Step Success");
                    // Process Output
                    try {
                        const scrollback = await fs__namespace.readFile(tempFilePath, 'utf-8');
                        console.log("Blade Runner: Raw Dump Content length:", scrollback.length);
                        const promptChar = '➜';
                        const lastPromptIndex = scrollback.lastIndexOf(promptChar);
                        if (lastPromptIndex === -1) {
                            console.warn("Blade Runner: Prompt char not found. Returning last 1000 chars.");
                            this.outputBuffer = scrollback.slice(-1000).trim();
                        }
                        else {
                            const searchArea = scrollback.substring(0, lastPromptIndex);
                            const secondLastPromptIndex = searchArea.lastIndexOf(promptChar);
                            if (secondLastPromptIndex === -1) {
                                this.outputBuffer = scrollback.substring(lastPromptIndex).trim();
                            }
                            else {
                                this.outputBuffer = scrollback.substring(secondLastPromptIndex).trim();
                            }
                        }
                        new obsidian.Notice('Command output captured!');
                    }
                    catch (readError) {
                        console.error("Blade Runner: Read/Parse Error", readError);
                        new obsidian.Notice(`Failed to parse output: ${readError.message}`);
                        this.outputBuffer = `## PARSING FAILED ##\n\n${readError.message}`;
                    }
                    finally {
                        await fs__namespace.unlink(tempFilePath).catch(e => console.error("Blade Runner: Failed to delete temp file", e));
                        this.isRunning = false;
                    }
                });
            }, 1000); // 1000ms delay to ensure command finished
        });
    }
    async pasteFromBuffer(editor) {
        const formattedOutput = this.outputBuffer;
        const cursor = editor.getCursor();
        const line = editor.getLine(cursor.line);
        editor.transaction({
            changes: [{ from: { line: cursor.line, ch: line.length }, text: formattedOutput }]
        });
    }
    async loadSettings() {
        this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    }
    async saveSettings() {
        await this.saveData(this.settings);
        this.app.workspace.updateOptions();
    }
}
function parseMetadata(langLine) {
    const tabMatch = langLine.match(/tab="([^"]+)"/);
    const paneMatch = langLine.match(/pane="([^"]+)"/);
    return {
        tab: tabMatch ? tabMatch[1] : undefined,
        pane: paneMatch ? paneMatch[1] : undefined
    };
}
class BladeRunnerSettingTab extends obsidian.PluginSettingTab {
    constructor(app, plugin) {
        super(app, plugin);
        this.plugin = plugin;
    }
    display() {
        const { containerEl } = this;
        containerEl.empty();
        containerEl.createEl('h2', { text: 'Blade Runner Settings' });
        new obsidian.Setting(containerEl)
            .setName('Zellij Session Name')
            .setDesc('Specify the Zellij session to target. If empty, uses the active session (if unique) or fails if multiple sessions exist.')
            .addText(text => text
            .setPlaceholder('e.g., pentest')
            .setValue(this.plugin.settings.zellijSessionName)
            .onChange(async (value) => {
            this.plugin.settings.zellijSessionName = value;
            await this.plugin.saveSettings();
        }));
        new obsidian.Setting(containerEl)
            .setName('Hotkeys')
            .setDesc('Hotkeys can be configured in Obsidian\'s main settings under "Hotkeys". Search for "Blade Runner" to find the commands.');
        new obsidian.Setting(containerEl)
            .setName('Large Output Line Limit')
            .setDesc('If captured output exceeds this many lines, it will be saved to a new file instead of pasted directly.')
            .addSlider(slider => slider
            .setLimits(20, 500, 10)
            .setValue(this.plugin.settings.largeOutputLineLimit)
            .setDynamicTooltip()
            .onChange(async (value) => {
            this.plugin.settings.largeOutputLineLimit = value;
            await this.plugin.saveSettings();
        }));
    }
}

module.exports = BladeRunnerPlugin;
//# sourceMappingURL=data:application/json;charset=utf-8;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoibWFpbi5qcyIsInNvdXJjZXMiOlsibWFpbi50cyJdLCJzb3VyY2VzQ29udGVudCI6WyJpbXBvcnQge1xuXHRBcHAsXG5cdEVkaXRvcixcblx0Tm90aWNlLFxuXHRQbHVnaW4sXG5cdFBsdWdpblNldHRpbmdUYWIsXG5cdFNldHRpbmcsXG5cdE1hcmtkb3duVmlld1xufSBmcm9tICdvYnNpZGlhbic7XG5cbmltcG9ydCB7IEVkaXRvclZpZXcgfSBmcm9tICdAY29kZW1pcnJvci92aWV3JztcbmltcG9ydCB7IHN5bnRheFRyZWUgfSBmcm9tICdAY29kZW1pcnJvci9sYW5ndWFnZSc7XG5pbXBvcnQgeyBTeW50YXhOb2RlIH0gZnJvbSAnQGxlemVyL2NvbW1vbic7XG5cbmltcG9ydCB7IGV4ZWMgfSBmcm9tICdjaGlsZF9wcm9jZXNzJztcbmltcG9ydCAqIGFzIG9zIGZyb20gJ29zJztcbmltcG9ydCAqIGFzIHBhdGggZnJvbSAncGF0aCc7XG5pbXBvcnQgKiBhcyBmcyBmcm9tICdmcy9wcm9taXNlcyc7XG5pbXBvcnQgeyByYW5kb21CeXRlcyB9IGZyb20gJ2NyeXB0byc7XG5cblxuaW50ZXJmYWNlIEJsYWRlUnVubmVyU2V0dGluZ3Mge1xuXHRydW5Ib3RrZXk6IHN0cmluZztcblx0cGFzdGVIb3RrZXk6IHN0cmluZztcblx0bGFyZ2VPdXRwdXRMaW5lTGltaXQ6IG51bWJlcjtcblx0emVsbGlqU2Vzc2lvbk5hbWU6IHN0cmluZztcbn1cblxuY29uc3QgREVGQVVMVF9TRVRUSU5HUzogQmxhZGVSdW5uZXJTZXR0aW5ncyA9IHtcblx0cnVuSG90a2V5OiAnQ3RybCtFbnRlcicsXG5cdHBhc3RlSG90a2V5OiAnQ3RybCtTaGlmdCtWJyxcblx0bGFyZ2VPdXRwdXRMaW5lTGltaXQ6IDEwMCxcblx0emVsbGlqU2Vzc2lvbk5hbWU6ICcnLFxufTtcblxuZXhwb3J0IGRlZmF1bHQgY2xhc3MgQmxhZGVSdW5uZXJQbHVnaW4gZXh0ZW5kcyBQbHVnaW4ge1xuXHRzZXR0aW5nczogQmxhZGVSdW5uZXJTZXR0aW5ncztcblx0b3V0cHV0QnVmZmVyOiBzdHJpbmcgPSAnJztcblx0cHJpdmF0ZSBpc1J1bm5pbmc6IGJvb2xlYW4gPSBmYWxzZTtcblxuXHRhc3luYyBvbmxvYWQoKSB7XG5cdFx0YXdhaXQgdGhpcy5sb2FkU2V0dGluZ3MoKTtcblx0XHR0aGlzLmFkZFNldHRpbmdUYWIobmV3IEJsYWRlUnVubmVyU2V0dGluZ1RhYih0aGlzLmFwcCwgdGhpcykpO1xuXG5cdFx0dGhpcy5hZGRDb21tYW5kKHtcblx0XHRcdGlkOiAncnVuLWNvbW1hbmQtaW4temVsbGlqJyxcblx0XHRcdG5hbWU6ICdSdW4gQ29tbWFuZCBhbmQgQ2FwdHVyZScsXG5cdFx0XHRlZGl0b3JDYWxsYmFjazogKGVkaXRvcjogRWRpdG9yLCB2aWV3OiBNYXJrZG93blZpZXcpID0+IHtcblx0XHRcdFx0Y29uc3QgY29tbWFuZCA9IGVkaXRvci5nZXRMaW5lKGVkaXRvci5nZXRDdXJzb3IoKS5saW5lKTtcblx0XHRcdFx0XG5cdFx0XHRcdGxldCB0YXJnZXRUYWI6IHN0cmluZyB8IHVuZGVmaW5lZDtcblx0XHRcdFx0bGV0IHRhcmdldFBhbmU6IHN0cmluZyB8IHVuZGVmaW5lZDtcblx0XHRcdFx0bGV0IGlzVmFsaWRCbG9jayA9IGZhbHNlO1xuXHRcdFx0XHRcblx0XHRcdFx0Ly8gQHRzLWlnbm9yZSAtIGFjY2VzcyBDTTYgdmlldyBkaXJlY3RseVxuXHRcdFx0XHRjb25zdCBjbVZpZXc6IEVkaXRvclZpZXcgPSB2aWV3LmVkaXRvci5jbTtcblx0XHRcdFx0XG5cdFx0XHRcdGNvbnN0IGN1cnNvckxpbmUgPSBlZGl0b3IuZ2V0Q3Vyc29yKCkubGluZTtcblx0XHRcdFx0Y29uc3QgY29tbWFuZExhbmd1YWdlcyA9IFsnYmxhZGUtYmFzaCcsICdibGFkZS1wb3dlcnNoZWxsJ107XG5cblx0XHRcdFx0Ly8gUm9idXN0IFRleHQtQmFzZWQgU2NhbjogV2FsayB1cHdhcmRzIHRvIGZpbmQgdGhlIGNvZGUgYmxvY2sgaGVhZGVyXG5cdFx0XHRcdGZvciAobGV0IGkgPSBjdXJzb3JMaW5lOyBpID49IDA7IGktLSkge1xuXHRcdFx0XHRcdGNvbnN0IGxpbmVUZXh0ID0gZWRpdG9yLmdldExpbmUoaSk7XG5cdFx0XHRcdFx0aWYgKGxpbmVUZXh0LnRyaW0oKS5zdGFydHNXaXRoKCdgYGAnKSkge1xuXHRcdFx0XHRcdFx0Y29uc3QgbGFuZ01hdGNoID0gbGluZVRleHQudHJpbSgpLm1hdGNoKC9eYGBgXFxzKihcXFMrKS8pO1xuXHRcdFx0XHRcdFx0aWYgKGxhbmdNYXRjaCkge1xuXHRcdFx0XHRcdFx0XHRjb25zdCBsYW5nID0gbGFuZ01hdGNoWzFdLnRvTG93ZXJDYXNlKCk7XG5cdFx0XHRcdFx0XHRcdGNvbnNvbGUubG9nKFwiQmxhZGUgUnVubmVyOiBGb3VuZCBwb3RlbnRpYWwgaGVhZGVyXCIsIHsgbGluZTogaSwgdGV4dDogbGluZVRleHQsIGxhbmcgfSk7XG5cdFx0XHRcdFx0XHRcdFxuXHRcdFx0XHRcdFx0XHRpZiAoY29tbWFuZExhbmd1YWdlcy5pbmNsdWRlcyhsYW5nKSkge1xuXHRcdFx0XHRcdFx0XHRcdGNvbnN0IG1ldGFkYXRhID0gcGFyc2VNZXRhZGF0YShsaW5lVGV4dCk7XG5cdFx0XHRcdFx0XHRcdFx0dGFyZ2V0VGFiID0gbWV0YWRhdGEudGFiO1xuXHRcdFx0XHRcdFx0XHRcdHRhcmdldFBhbmUgPSBtZXRhZGF0YS5wYW5lO1xuXHRcdFx0XHRcdFx0XHRcdGlzVmFsaWRCbG9jayA9IHRydWU7XG5cdFx0XHRcdFx0XHRcdFx0Y29uc29sZS5sb2coXCJCbGFkZSBSdW5uZXI6IFZhbGlkIHRhcmdldGVkIGJsb2NrIGZvdW5kXCIsIHsgdGFyZ2V0VGFiLCB0YXJnZXRQYW5lIH0pO1xuXHRcdFx0XHRcdFx0XHR9IGVsc2Uge1xuXHRcdFx0XHRcdFx0XHRcdGNvbnNvbGUubG9nKFwiQmxhZGUgUnVubmVyOiBCbG9jayBsYW5ndWFnZSBub3Qgc3VwcG9ydGVkXCIsIGxhbmcpO1xuXHRcdFx0XHRcdFx0XHR9XG5cdFx0XHRcdFx0XHR9IGVsc2Uge1xuXHRcdFx0XHRcdFx0XHRjb25zb2xlLmxvZyhcIkJsYWRlIFJ1bm5lcjogRm91bmQgYmFja3RpY2tzIGJ1dCBubyBsYW5ndWFnZSAoY2xvc2luZyB0YWcgb3IgZW1wdHkpXCIsIGxpbmVUZXh0KTtcblx0XHRcdFx0XHRcdH1cblx0XHRcdFx0XHRcdC8vIE9uY2Ugd2UgaGl0IGFueSBiYWNrdGlja3MgZ29pbmcgdXAsIHRoYXQncyB0aGUgYm91bmRhcnkuIFN0b3Agc2VhcmNoaW5nLlxuXHRcdFx0XHRcdFx0YnJlYWs7XG5cdFx0XHRcdFx0fVxuXHRcdFx0XHR9XG5cblx0XHRcdFx0aWYgKCFpc1ZhbGlkQmxvY2sgfHwgIXRhcmdldFRhYiB8fCAhdGFyZ2V0UGFuZSkge1xuXHRcdFx0XHRcdGNvbnNvbGUud2FybihcIkJsYWRlIFJ1bm5lcjogQmxvY2sgdmFsaWRhdGlvbiBmYWlsZWRcIiwgeyBpc1ZhbGlkQmxvY2ssIHRhcmdldFRhYiwgdGFyZ2V0UGFuZSB9KTtcblx0XHRcdFx0XHRuZXcgTm90aWNlKFwiQmxhZGUgUnVubmVyOiBDdXJzb3IgbXVzdCBiZSBpbnNpZGUgYSB0YXJnZXRlZCBjb2RlIGJsb2NrIHdpdGggQk9USCB0YWI9XFxcIi4uLlxcXCIgQU5EIHBhbmU9XFxcIi4uLlxcXCJcIik7XG5cdFx0XHRcdFx0cmV0dXJuO1xuXHRcdFx0XHR9XG5cblx0XHRcdFx0dGhpcy5ydW5Db21tYW5kQW5kQ2FwdHVyZShjb21tYW5kLCB1bmRlZmluZWQsIHRhcmdldFRhYiwgdGFyZ2V0UGFuZSk7XG5cdFx0XHR9LFxuXHRcdH0pO1xuXG5cdFx0dGhpcy5hZGRDb21tYW5kKHtcblx0XHRcdGlkOiAncGFzdGUtZnJvbS1idWZmZXInLFxuXHRcdFx0bmFtZTogJ1Bhc3RlIGZyb20gQ2FwdHVyZSBCdWZmZXInLFxuXHRcdFx0ZWRpdG9yQ2FsbGJhY2s6IChlZGl0b3I6IEVkaXRvcikgPT4ge1xuXHRcdFx0XHR0aGlzLnBhc3RlRnJvbUJ1ZmZlcihlZGl0b3IpO1xuXHRcdFx0fSxcblx0XHR9KTtcblx0fVxuXG5cdGFzeW5jIHJ1bkNvbW1hbmRBbmRDYXB0dXJlKGNvbW1hbmQ6IHN0cmluZywgdmlldz86IEVkaXRvclZpZXcsIHRhcmdldFRhYj86IHN0cmluZywgdGFyZ2V0UGFuZT86IHN0cmluZykge1xuXHRcdGlmICh0aGlzLmlzUnVubmluZykge1xuXHRcdFx0bmV3IE5vdGljZShcIkEgY29tbWFuZCBpcyBhbHJlYWR5IHJ1bm5pbmcuXCIpO1xuXHRcdFx0cmV0dXJuO1xuXHRcdH1cblx0XHRpZiAoIWNvbW1hbmQgfHwgY29tbWFuZC50cmltKCkgPT09ICcnKSByZXR1cm47XG5cblx0XHR0aGlzLmlzUnVubmluZyA9IHRydWU7XG5cdFx0XG5cdFx0Y29uc3QgdGVtcEZpbGVQYXRoID0gcGF0aC5qb2luKG9zLnRtcGRpcigpLCBgYnItb3V0cHV0LSR7cmFuZG9tQnl0ZXMoOCkudG9TdHJpbmcoJ2hleCcpfS5sb2dgKTtcblx0XHRcblx0XHRsZXQgemVsbGlqQ21kUHJlZml4ID0gJ3plbGxpaic7XG5cdFx0aWYgKHRoaXMuc2V0dGluZ3MuemVsbGlqU2Vzc2lvbk5hbWUpIHtcblx0XHRcdHplbGxpakNtZFByZWZpeCArPSBgIC0tc2Vzc2lvbiAke3RoaXMuc2V0dGluZ3MuemVsbGlqU2Vzc2lvbk5hbWV9YDtcblx0XHR9XG5cblx0XHQvLyBBTFdBWVMgdXNlIHRoZSBwaXBlIG1lY2hhbmlzbVxuXHRcdGNvbnN0IHBheWxvYWQgPSBKU09OLnN0cmluZ2lmeSh7XG5cdFx0XHR0YWI6IHRhcmdldFRhYiB8fCBudWxsLFxuXHRcdFx0cGFuZTogdGFyZ2V0UGFuZSB8fCBudWxsLFxuXHRcdFx0Y29tbWFuZDogY29tbWFuZFxuXHRcdH0pO1xuXHRcdFxuXHRcdGNvbnNvbGUubG9nKFwiQmxhZGUgUnVubmVyOiBTZW5kaW5nIFBheWxvYWRcIiwgcGF5bG9hZCk7XG5cblx0XHQgICAgICAgIGNvbnN0IGVzY2FwZWRQYXlsb2FkID0gcGF5bG9hZC5yZXBsYWNlKC8nL2csIFwiJ1xcXCInXFxcIidcIik7XHRcdGNvbnN0IHBpcGVDb21tYW5kID0gYCR7emVsbGlqQ21kUHJlZml4fSBwaXBlIC0tbmFtZSBibGFkZS1ydW5uZXIgLS0gJyR7ZXNjYXBlZFBheWxvYWR9JyA8IC9kZXYvbnVsbGA7XG5cdFx0Y29uc3QgZHVtcENvbW1hbmQgPSBgJHt6ZWxsaWpDbWRQcmVmaXh9IGFjdGlvbiBkdW1wLXNjcmVlbiBcIiR7dGVtcEZpbGVQYXRofVwiYDtcblx0XHRcblx0XHRcdFx0Y29uc29sZS5sb2coXCJCbGFkZSBSdW5uZXI6IFN0ZXAgMSAtIFBpcGUgQ29tbWFuZFwiLCBwaXBlQ29tbWFuZCk7XG5cblx0XHRcdFx0ZXhlYyhwaXBlQ29tbWFuZCwgeyB0aW1lb3V0OiAyMDAwIH0sIGFzeW5jIChlcnJvciwgc3Rkb3V0LCBzdGRlcnIpID0+IHtcblx0XHRcdFx0XHRpZiAoZXJyb3IgJiYgIWVycm9yLmtpbGxlZCkge1xuXHRcdFx0XHRcdFx0Y29uc29sZS5lcnJvcihcIkJsYWRlIFJ1bm5lcjogUGlwZSBTdGVwIEZhaWxlZFwiLCB7IFxuXHRcdFx0XHRcdFx0XHRtZXNzYWdlOiBlcnJvci5tZXNzYWdlLFxuXHRcdFx0XHRcdFx0XHRjb2RlOiBlcnJvci5jb2RlLFxuXHRcdFx0XHRcdFx0XHRzdGRvdXQsIFxuXHRcdFx0XHRcdFx0XHRzdGRlcnIgXG5cdFx0XHRcdFx0XHR9KTtcblx0XHRcdFx0XHRcdHRoaXMuaXNSdW5uaW5nID0gZmFsc2U7XG5cdFx0XHRcdFx0XHRyZXR1cm47XG5cdFx0XHRcdFx0fVxuXHRcdFx0XHRcdFxuXHRcdFx0XHRcdGlmIChlcnJvciAmJiBlcnJvci5raWxsZWQpIHtcblx0XHRcdFx0XHRcdGNvbnNvbGUubG9nKFwiQmxhZGUgUnVubmVyOiBQaXBlIHRpbWVkIG91dCAoMnMpIC0gdGhpcyBpcyBleHBlY3RlZCBpZiBDTEkgc3RheXMgb3Blbi4gQ29udGludWluZyB0byBkdW1wLi4uXCIpO1xuXHRcdFx0XHRcdH0gZWxzZSB7XG5cdFx0XHRcdFx0XHRjb25zb2xlLmxvZyhcIkJsYWRlIFJ1bm5lcjogUGlwZSBTdGVwIFN1Y2Nlc3NcIiwgeyBzdGRvdXQsIHN0ZGVyciB9KTtcblx0XHRcdFx0XHR9XG5cblx0XHRcdFx0XHQvLyBTdGVwIDI6IFdhaXRcblx0XHRcdFx0XHRzZXRUaW1lb3V0KCgpID0+IHtcblx0XHRcdFx0XHRcdGNvbnNvbGUubG9nKFwiQmxhZGUgUnVubmVyOiBTdGVwIDIgLSBEdW1wIENvbW1hbmRcIiwgZHVtcENvbW1hbmQpO1xuXHRcdFx0XHRcdFx0ZXhlYyhkdW1wQ29tbWFuZCwgeyB0aW1lb3V0OiA1MDAwIH0sIGFzeW5jIChlcnJvciwgc3Rkb3V0LCBzdGRlcnIpID0+IHtcblx0XHRcdFx0XHRcdFx0aWYgKGVycm9yKSB7XG5cdFx0XHRcdFx0XHRcdFx0Y29uc29sZS5lcnJvcihcIkJsYWRlIFJ1bm5lcjogRHVtcCBTdGVwIEZhaWxlZFwiLCB7IFxuXHRcdFx0XHRcdFx0XHRcdFx0bWVzc2FnZTogZXJyb3IubWVzc2FnZSxcblx0XHRcdFx0XHRcdFx0XHRcdHN0ZG91dCwgXG5cdFx0XHRcdFx0XHRcdFx0XHRzdGRlcnIgXG5cdFx0XHRcdFx0XHRcdFx0fSk7XG5cdFx0XHRcdFx0XHRcdFx0bmV3IE5vdGljZShgWmVsbGlqIER1bXAgRXJyb3I6ICR7ZXJyb3IubWVzc2FnZX1gKTtcblx0XHRcdFx0XHRcdFx0XHR0aGlzLmlzUnVubmluZyA9IGZhbHNlO1xuXHRcdFx0XHRcdFx0XHRcdHJldHVybjtcblx0XHRcdFx0XHRcdFx0fVxuXHRcdFx0XHRcdFx0XHRjb25zb2xlLmxvZyhcIkJsYWRlIFJ1bm5lcjogRHVtcCBTdGVwIFN1Y2Nlc3NcIik7XG5cblx0XHRcdFx0XHRcdFx0Ly8gUHJvY2VzcyBPdXRwdXRcblx0XHRcdFx0XHRcdFx0dHJ5IHtcblx0XHRcdFx0XHRcdFx0XHRjb25zdCBzY3JvbGxiYWNrID0gYXdhaXQgZnMucmVhZEZpbGUodGVtcEZpbGVQYXRoLCAndXRmLTgnKTtcblx0XHRcdFx0XHRcdFx0XHRjb25zb2xlLmxvZyhcIkJsYWRlIFJ1bm5lcjogUmF3IER1bXAgQ29udGVudCBsZW5ndGg6XCIsIHNjcm9sbGJhY2subGVuZ3RoKTtcblxuXHRcdFx0XHRcdFx0XHRcdGNvbnN0IHByb21wdENoYXIgPSAn4p6cJztcblx0XHRcdFx0XHRcdFx0XHRcblx0XHRcdFx0XHRcdFx0XHRjb25zdCBsYXN0UHJvbXB0SW5kZXggPSBzY3JvbGxiYWNrLmxhc3RJbmRleE9mKHByb21wdENoYXIpO1xuXHRcdFx0XHRcdFx0XHRcdGlmIChsYXN0UHJvbXB0SW5kZXggPT09IC0xKSB7XG5cdFx0XHRcdFx0XHRcdFx0XHRjb25zb2xlLndhcm4oXCJCbGFkZSBSdW5uZXI6IFByb21wdCBjaGFyIG5vdCBmb3VuZC4gUmV0dXJuaW5nIGxhc3QgMTAwMCBjaGFycy5cIik7XG5cdFx0XHRcdFx0XHRcdFx0XHR0aGlzLm91dHB1dEJ1ZmZlciA9IHNjcm9sbGJhY2suc2xpY2UoLTEwMDApLnRyaW0oKTtcblx0XHRcdFx0XHRcdFx0XHR9IGVsc2Uge1xuXHRcdFx0XHRcdFx0XHRcdFx0Y29uc3Qgc2VhcmNoQXJlYSA9IHNjcm9sbGJhY2suc3Vic3RyaW5nKDAsIGxhc3RQcm9tcHRJbmRleCk7XG5cdFx0XHRcdFx0XHRcdFx0XHRjb25zdCBzZWNvbmRMYXN0UHJvbXB0SW5kZXggPSBzZWFyY2hBcmVhLmxhc3RJbmRleE9mKHByb21wdENoYXIpO1xuXHRcdFx0XHRcdFx0XHRcdFx0XG5cdFx0XHRcdFx0XHRcdFx0XHRpZiAoc2Vjb25kTGFzdFByb21wdEluZGV4ID09PSAtMSkge1xuXHRcdFx0XHRcdFx0XHRcdFx0XHR0aGlzLm91dHB1dEJ1ZmZlciA9IHNjcm9sbGJhY2suc3Vic3RyaW5nKGxhc3RQcm9tcHRJbmRleCkudHJpbSgpO1xuXHRcdFx0XHRcdFx0XHRcdFx0fSBlbHNlIHtcblx0XHRcdFx0XHRcdFx0XHRcdFx0dGhpcy5vdXRwdXRCdWZmZXIgPSBzY3JvbGxiYWNrLnN1YnN0cmluZyhzZWNvbmRMYXN0UHJvbXB0SW5kZXgpLnRyaW0oKTtcblx0XHRcdFx0XHRcdFx0XHRcdH1cblx0XHRcdFx0XHRcdFx0XHR9XG5cdFx0XHRcdFx0XHRcdFx0bmV3IE5vdGljZSgnQ29tbWFuZCBvdXRwdXQgY2FwdHVyZWQhJyk7XG5cblx0XHRcdFx0XHRcdFx0fSBjYXRjaCAocmVhZEVycm9yKSB7XG5cdFx0XHRcdFx0XHRcdFx0Y29uc29sZS5lcnJvcihcIkJsYWRlIFJ1bm5lcjogUmVhZC9QYXJzZSBFcnJvclwiLCByZWFkRXJyb3IpO1xuXHRcdFx0XHRcdFx0XHRcdG5ldyBOb3RpY2UoYEZhaWxlZCB0byBwYXJzZSBvdXRwdXQ6ICR7cmVhZEVycm9yLm1lc3NhZ2V9YCk7XG5cdFx0XHRcdFx0XHRcdFx0dGhpcy5vdXRwdXRCdWZmZXIgPSBgIyMgUEFSU0lORyBGQUlMRUQgIyNcXG5cXG4ke3JlYWRFcnJvci5tZXNzYWdlfWA7XG5cdFx0XHRcdFx0XHRcdH0gZmluYWxseSB7XG5cdFx0XHRcdFx0XHRcdFx0YXdhaXQgZnMudW5saW5rKHRlbXBGaWxlUGF0aCkuY2F0Y2goZSA9PiBjb25zb2xlLmVycm9yKFwiQmxhZGUgUnVubmVyOiBGYWlsZWQgdG8gZGVsZXRlIHRlbXAgZmlsZVwiLCBlKSk7XG5cdFx0XHRcdFx0XHRcdFx0dGhpcy5pc1J1bm5pbmcgPSBmYWxzZTtcblx0XHRcdFx0XHRcdFx0fVxuXHRcdFx0XHRcdFx0fSk7XG5cdFx0XHRcdFx0fSwgMTAwMCk7IC8vIDEwMDBtcyBkZWxheSB0byBlbnN1cmUgY29tbWFuZCBmaW5pc2hlZFxuXHRcdFx0XHR9KTtcdH1cblxuXHRhc3luYyBwYXN0ZUZyb21CdWZmZXIoZWRpdG9yOiBFZGl0b3IpIHtcblx0XHRjb25zdCBmb3JtYXR0ZWRPdXRwdXQgPSB0aGlzLm91dHB1dEJ1ZmZlcjtcblx0XHRjb25zdCBjdXJzb3IgPSBlZGl0b3IuZ2V0Q3Vyc29yKCk7XG5cdFx0Y29uc3QgbGluZSA9IGVkaXRvci5nZXRMaW5lKGN1cnNvci5saW5lKTtcblx0XHRcblx0XHRlZGl0b3IudHJhbnNhY3Rpb24oe1xuXHRcdFx0Y2hhbmdlczogW3sgZnJvbTogeyBsaW5lOiBjdXJzb3IubGluZSwgY2g6IGxpbmUubGVuZ3RoIH0sIHRleHQ6IGZvcm1hdHRlZE91dHB1dCB9XVxuXHRcdH0pO1xuXHR9XG5cblx0YXN5bmMgbG9hZFNldHRpbmdzKCkge1xuXHRcdHRoaXMuc2V0dGluZ3MgPSBPYmplY3QuYXNzaWduKHt9LCBERUZBVUxUX1NFVFRJTkdTLCBhd2FpdCB0aGlzLmxvYWREYXRhKCkpO1xuXHR9XG5cblx0YXN5bmMgc2F2ZVNldHRpbmdzKCkge1xuXHRcdGF3YWl0IHRoaXMuc2F2ZURhdGEodGhpcy5zZXR0aW5ncyk7XG5cdFx0dGhpcy5hcHAud29ya3NwYWNlLnVwZGF0ZU9wdGlvbnMoKTtcblx0fVxufVxuXG5mdW5jdGlvbiBwYXJzZU1ldGFkYXRhKGxhbmdMaW5lOiBzdHJpbmcpOiB7IHRhYj86IHN0cmluZywgcGFuZT86IHN0cmluZyB9IHtcblx0Y29uc3QgdGFiTWF0Y2ggPSBsYW5nTGluZS5tYXRjaCgvdGFiPVwiKFteXCJdKylcIi8pO1xuXHRjb25zdCBwYW5lTWF0Y2ggPSBsYW5nTGluZS5tYXRjaCgvcGFuZT1cIihbXlwiXSspXCIvKTtcblx0cmV0dXJuIHtcblx0XHR0YWI6IHRhYk1hdGNoID8gdGFiTWF0Y2hbMV0gOiB1bmRlZmluZWQsXG5cdFx0cGFuZTogcGFuZU1hdGNoID8gcGFuZU1hdGNoWzFdIDogdW5kZWZpbmVkXG5cdH07XG59XG5cbmNsYXNzIEJsYWRlUnVubmVyU2V0dGluZ1RhYiBleHRlbmRzIFBsdWdpblNldHRpbmdUYWIge1xuXHRwbHVnaW46IEJsYWRlUnVubmVyUGx1Z2luO1xuXG5cdGNvbnN0cnVjdG9yKGFwcDogQXBwLCBwbHVnaW46IEJsYWRlUnVubmVyUGx1Z2luKSB7XG5cdFx0c3VwZXIoYXBwLCBwbHVnaW4pO1xuXHRcdHRoaXMucGx1Z2luID0gcGx1Z2luO1xuXHR9XG5cblx0ZGlzcGxheSgpOiB2b2lkIHtcblx0XHRjb25zdCB7IGNvbnRhaW5lckVsIH0gPSB0aGlzO1xuXHRcdGNvbnRhaW5lckVsLmVtcHR5KCk7XG5cdFx0Y29udGFpbmVyRWwuY3JlYXRlRWwoJ2gyJywgeyB0ZXh0OiAnQmxhZGUgUnVubmVyIFNldHRpbmdzJyB9KTtcblxuXHRcdG5ldyBTZXR0aW5nKGNvbnRhaW5lckVsKVxuXHRcdFx0LnNldE5hbWUoJ1plbGxpaiBTZXNzaW9uIE5hbWUnKVxuXHRcdFx0LnNldERlc2MoJ1NwZWNpZnkgdGhlIFplbGxpaiBzZXNzaW9uIHRvIHRhcmdldC4gSWYgZW1wdHksIHVzZXMgdGhlIGFjdGl2ZSBzZXNzaW9uIChpZiB1bmlxdWUpIG9yIGZhaWxzIGlmIG11bHRpcGxlIHNlc3Npb25zIGV4aXN0LicpXG5cdFx0XHQuYWRkVGV4dCh0ZXh0ID0+IHRleHRcblx0XHRcdFx0LnNldFBsYWNlaG9sZGVyKCdlLmcuLCBwZW50ZXN0Jylcblx0XHRcdFx0LnNldFZhbHVlKHRoaXMucGx1Z2luLnNldHRpbmdzLnplbGxpalNlc3Npb25OYW1lKVxuXHRcdFx0XHQub25DaGFuZ2UoYXN5bmMgKHZhbHVlKSA9PiB7XG5cdFx0XHRcdFx0dGhpcy5wbHVnaW4uc2V0dGluZ3MuemVsbGlqU2Vzc2lvbk5hbWUgPSB2YWx1ZTtcblx0XHRcdFx0XHRhd2FpdCB0aGlzLnBsdWdpbi5zYXZlU2V0dGluZ3MoKTtcblx0XHRcdFx0fSkpO1xuXG5cdFx0bmV3IFNldHRpbmcoY29udGFpbmVyRWwpXG5cdFx0XHQuc2V0TmFtZSgnSG90a2V5cycpXG5cdFx0XHQuc2V0RGVzYygnSG90a2V5cyBjYW4gYmUgY29uZmlndXJlZCBpbiBPYnNpZGlhblxcJ3MgbWFpbiBzZXR0aW5ncyB1bmRlciBcIkhvdGtleXNcIi4gU2VhcmNoIGZvciBcIkJsYWRlIFJ1bm5lclwiIHRvIGZpbmQgdGhlIGNvbW1hbmRzLicpO1xuXHRcdFx0XG5cdFx0bmV3IFNldHRpbmcoY29udGFpbmVyRWwpXG5cdFx0XHQuc2V0TmFtZSgnTGFyZ2UgT3V0cHV0IExpbmUgTGltaXQnKVxuXHRcdFx0LnNldERlc2MoJ0lmIGNhcHR1cmVkIG91dHB1dCBleGNlZWRzIHRoaXMgbWFueSBsaW5lcywgaXQgd2lsbCBiZSBzYXZlZCB0byBhIG5ldyBmaWxlIGluc3RlYWQgb2YgcGFzdGVkIGRpcmVjdGx5LicpXG5cdFx0XHQuYWRkU2xpZGVyKHNsaWRlciA9PiBzbGlkZXJcblx0XHRcdFx0LnNldExpbWl0cygyMCwgNTAwLCAxMClcblx0XHRcdFx0LnNldFZhbHVlKHRoaXMucGx1Z2luLnNldHRpbmdzLmxhcmdlT3V0cHV0TGluZUxpbWl0KVxuXHRcdFx0XHQuc2V0RHluYW1pY1Rvb2x0aXAoKVxuXHRcdFx0XHQub25DaGFuZ2UoYXN5bmMgKHZhbHVlKSA9PiB7XG5cdFx0XHRcdFx0dGhpcy5wbHVnaW4uc2V0dGluZ3MubGFyZ2VPdXRwdXRMaW5lTGltaXQgPSB2YWx1ZTtcblx0XHRcdFx0XHRhd2FpdCB0aGlzLnBsdWdpbi5zYXZlU2V0dGluZ3MoKTtcblx0XHRcdFx0fSkpO1xuXHR9XG59XG4iXSwibmFtZXMiOlsiUGx1Z2luIiwiTm90aWNlIiwicGF0aCIsIm9zIiwicmFuZG9tQnl0ZXMiLCJleGVjIiwiZnMiLCJQbHVnaW5TZXR0aW5nVGFiIiwiU2V0dGluZyJdLCJtYXBwaW5ncyI6Ijs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7O0FBNEJBLE1BQU0sZ0JBQWdCLEdBQXdCO0FBQzdDLElBQUEsU0FBUyxFQUFFLFlBQVk7QUFDdkIsSUFBQSxXQUFXLEVBQUUsY0FBYztBQUMzQixJQUFBLG9CQUFvQixFQUFFLEdBQUc7QUFDekIsSUFBQSxpQkFBaUIsRUFBRSxFQUFFO0NBQ3JCO0FBRWEsTUFBTyxpQkFBa0IsU0FBUUEsZUFBTSxDQUFBO0FBQXJELElBQUEsV0FBQSxHQUFBOztRQUVDLElBQUEsQ0FBQSxZQUFZLEdBQVcsRUFBRTtRQUNqQixJQUFBLENBQUEsU0FBUyxHQUFZLEtBQUs7SUF3TG5DO0FBdExDLElBQUEsTUFBTSxNQUFNLEdBQUE7QUFDWCxRQUFBLE1BQU0sSUFBSSxDQUFDLFlBQVksRUFBRTtBQUN6QixRQUFBLElBQUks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
