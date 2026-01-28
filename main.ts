import {
	App,
	Editor,
	Notice,
	Plugin,
	PluginSettingTab,
	Setting,
	MarkdownView
} from 'obsidian';

import { EditorView } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import { SyntaxNode } from '@lezer/common';

import { exec } from 'child_process';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs/promises';
import { randomBytes } from 'crypto';


interface BladeRunnerSettings {
	runHotkey: string;
	pasteHotkey: string;
	largeOutputLineLimit: number;
	zellijSessionName: string;
}

const DEFAULT_SETTINGS: BladeRunnerSettings = {
	runHotkey: 'Ctrl+Enter',
	pasteHotkey: 'Ctrl+Shift+V',
	largeOutputLineLimit: 100,
	zellijSessionName: '',
};

export default class BladeRunnerPlugin extends Plugin {
	settings: BladeRunnerSettings;
	outputBuffer: string = '';
	private isRunning: boolean = false;

	async onload() {
		await this.loadSettings();
		this.addSettingTab(new BladeRunnerSettingTab(this.app, this));

		this.addCommand({
			id: 'run-command-in-zellij',
			name: 'Run Command and Capture',
			editorCallback: (editor: Editor, view: MarkdownView) => {
				const command = editor.getLine(editor.getCursor().line);
				
				let targetTab: string | undefined;
				let targetPane: string | undefined;
				let isValidBlock = false;
				
				// @ts-ignore - access CM6 view directly
				const cmView: EditorView = view.editor.cm;
				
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
							} else {
								console.log("Blade Runner: Block language not supported", lang);
							}
						} else {
							console.log("Blade Runner: Found backticks but no language (closing tag or empty)", lineText);
						}
						// Once we hit any backticks going up, that's the boundary. Stop searching.
						break;
					}
				}

				if (!isValidBlock || !targetTab || !targetPane) {
					console.warn("Blade Runner: Block validation failed", { isValidBlock, targetTab, targetPane });
					new Notice("Blade Runner: Cursor must be inside a targeted code block with BOTH tab=\"...\" AND pane=\"...\"");
					return;
				}

				this.runCommandAndCapture(command, undefined, targetTab, targetPane);
			},
		});

		this.addCommand({
			id: 'paste-from-buffer',
			name: 'Paste from Capture Buffer',
			editorCallback: (editor: Editor) => {
				this.pasteFromBuffer(editor);
			},
		});
	}

	async runCommandAndCapture(command: string, view?: EditorView, targetTab?: string, targetPane?: string) {
		if (this.isRunning) {
			new Notice("A command is already running.");
			return;
		}
		if (!command || command.trim() === '') return;

		this.isRunning = true;
		
		const tempFilePath = path.join(os.tmpdir(), `br-output-${randomBytes(8).toString('hex')}.log`);
		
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

		        const escapedPayload = payload.replace(/'/g, "'\"'\"'");		const pipeCommand = `${zellijCmdPrefix} pipe --name blade-runner -- '${escapedPayload}' < /dev/null`;
		const dumpCommand = `${zellijCmdPrefix} action dump-screen "${tempFilePath}"`;
		
				console.log("Blade Runner: Step 1 - Pipe Command", pipeCommand);

				exec(pipeCommand, { timeout: 2000 }, async (error, stdout, stderr) => {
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
					} else {
						console.log("Blade Runner: Pipe Step Success", { stdout, stderr });
					}

					// Step 2: Wait
					setTimeout(() => {
						console.log("Blade Runner: Step 2 - Dump Command", dumpCommand);
						exec(dumpCommand, { timeout: 5000 }, async (error, stdout, stderr) => {
							if (error) {
								console.error("Blade Runner: Dump Step Failed", { 
									message: error.message,
									stdout, 
									stderr 
								});
								new Notice(`Zellij Dump Error: ${error.message}`);
								this.isRunning = false;
								return;
							}
							console.log("Blade Runner: Dump Step Success");

							// Process Output
							try {
								const scrollback = await fs.readFile(tempFilePath, 'utf-8');
								console.log("Blade Runner: Raw Dump Content length:", scrollback.length);

								const promptChar = '➜';
								
								const lastPromptIndex = scrollback.lastIndexOf(promptChar);
								if (lastPromptIndex === -1) {
									console.warn("Blade Runner: Prompt char not found. Returning last 1000 chars.");
									this.outputBuffer = scrollback.slice(-1000).trim();
								} else {
									const searchArea = scrollback.substring(0, lastPromptIndex);
									const secondLastPromptIndex = searchArea.lastIndexOf(promptChar);
									
									if (secondLastPromptIndex === -1) {
										this.outputBuffer = scrollback.substring(lastPromptIndex).trim();
									} else {
										this.outputBuffer = scrollback.substring(secondLastPromptIndex).trim();
									}
								}
								new Notice('Command output captured!');

							} catch (readError) {
								console.error("Blade Runner: Read/Parse Error", readError);
								new Notice(`Failed to parse output: ${readError.message}`);
								this.outputBuffer = `## PARSING FAILED ##\n\n${readError.message}`;
							} finally {
								await fs.unlink(tempFilePath).catch(e => console.error("Blade Runner: Failed to delete temp file", e));
								this.isRunning = false;
							}
						});
					}, 1000); // 1000ms delay to ensure command finished
				});	}

	async pasteFromBuffer(editor: Editor) {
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

function parseMetadata(langLine: string): { tab?: string, pane?: string } {
	const tabMatch = langLine.match(/tab="([^"]+)"/);
	const paneMatch = langLine.match(/pane="([^"]+)"/);
	return {
		tab: tabMatch ? tabMatch[1] : undefined,
		pane: paneMatch ? paneMatch[1] : undefined
	};
}

class BladeRunnerSettingTab extends PluginSettingTab {
	plugin: BladeRunnerPlugin;

	constructor(app: App, plugin: BladeRunnerPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		containerEl.createEl('h2', { text: 'Blade Runner Settings' });

		new Setting(containerEl)
			.setName('Zellij Session Name')
			.setDesc('Specify the Zellij session to target. If empty, uses the active session (if unique) or fails if multiple sessions exist.')
			.addText(text => text
				.setPlaceholder('e.g., pentest')
				.setValue(this.plugin.settings.zellijSessionName)
				.onChange(async (value) => {
					this.plugin.settings.zellijSessionName = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Hotkeys')
			.setDesc('Hotkeys can be configured in Obsidian\'s main settings under "Hotkeys". Search for "Blade Runner" to find the commands.');
			
		new Setting(containerEl)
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
