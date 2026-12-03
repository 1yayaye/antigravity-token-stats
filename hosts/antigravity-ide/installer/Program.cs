using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace AntiTokenIdeSetup
{
    internal static class Program
    {
        private const int ATTACH_PARENT_PROCESS = -1;
        private static readonly IntPtr DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = new IntPtr(-4);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AttachConsole(int dwProcessId);

        [STAThread]
        static int Main(string[] args)
        {
            AppContext.SetSwitch("Switch.System.IO.UseLegacyPathHandling", false);
            AppContext.SetSwitch("Switch.System.IO.BlockLongPaths", false);

            ContractInfo contract = IdePatcher.LoadContract();

            if (HasCliAction(args))
            {
                if (!Console.IsOutputRedirected)
                {
                    AttachConsole(ATTACH_PARENT_PROCESS);
                }
                return RunCli(args, contract);
            }

            try
            {
                if (Environment.OSVersion.Version.Major >= 10)
                {
                    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
                }
            }
            catch { }

            string initialDir = GetArgValue(args, "--dir");
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new SetupForm(contract, initialDir));
            return 0;
        }

        private static bool HasCliAction(string[] args)
        {
            foreach (string a in args)
            {
                if (a == "--help" || a == "-h" ||
                    a == "--install" || a == "--uninstall" || a == "--inspect")
                {
                    return true;
                }
            }
            return false;
        }

        private static int RunCli(string[] args, ContractInfo contract)
        {
            try
            {
                if (HasFlag(args, "--help") || HasFlag(args, "-h"))
                {
                    Console.WriteLine($"Antigravity IDE Token Stats Setup v{contract.Version}");
                    Console.WriteLine("Usage:");
                    Console.WriteLine("  AntiTokenIdeSetup.exe                     Launch GUI");
                    Console.WriteLine("  AntiTokenIdeSetup.exe --install [--dir <path>]");
                    Console.WriteLine("  AntiTokenIdeSetup.exe --uninstall [--dir <path>]");
                    Console.WriteLine("  AntiTokenIdeSetup.exe --inspect [--dir <path>]");
                    return 0;
                }

                string dir = GetArgValue(args, "--dir") ?? IdePatcher.FindIdeDir();

                if (HasFlag(args, "--inspect"))
                {
                    IdeInspection info = IdePatcher.Inspect(dir, contract);
                    Console.WriteLine($"dir={info.InstallDir}");
                    Console.WriteLine($"valid={info.IsValid}");
                    Console.WriteLine($"patched={info.IsPatched}");
                    Console.WriteLine($"backup={info.HasBackup}");
                    Console.WriteLine($"running={info.IsRunning}");
                    if (!string.IsNullOrEmpty(info.Error)) Console.WriteLine($"error={info.Error}");
                    return info.IsValid ? 0 : 1;
                }

                if (HasFlag(args, "--install"))
                {
                    PatchResult res = IdePatcher.Install(dir, contract, Console.WriteLine);
                    Console.WriteLine($"SUCCESS: Installed to {res.InstallDir} (backupCreated={res.BackupCreated})");
                    return 0;
                }

                if (HasFlag(args, "--uninstall"))
                {
                    PatchResult res = IdePatcher.Uninstall(dir, contract, Console.WriteLine);
                    Console.WriteLine($"SUCCESS: Uninstalled from {res.InstallDir} (restored={res.Restored})");
                    return 0;
                }

                return 1;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"ERROR: {ex.Message}");
                return 1;
            }
        }

        private static bool HasFlag(string[] args, string flag)
        {
            foreach (string a in args)
            {
                if (string.Equals(a, flag, StringComparison.OrdinalIgnoreCase)) return true;
            }
            return false;
        }

        private static string GetArgValue(string[] args, string name)
        {
            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                if (a.StartsWith(name + "=", StringComparison.OrdinalIgnoreCase))
                {
                    return a.Substring(name.Length + 1);
                }
                if (string.Equals(a, name, StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                {
                    return args[i + 1];
                }
            }
            return null;
        }
    }

    internal sealed class SetupForm : Form
    {
        private readonly ContractInfo _contract;
        private readonly TextBox _dirBox;
        private readonly Label _statusLabel;
        private readonly Button _installBtn;
        private readonly Button _uninstallBtn;
        private readonly Button _launchBtn;
        private readonly TextBox _logBox;

        public SetupForm(ContractInfo contract, string initialDir)
        {
            _contract = contract;

            Text = $"Antigravity IDE Token Stats 安装程序 v{contract.Version}";
            ClientSize = new Size(560, 390);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            Font = new Font("Microsoft YaHei UI", 9.5F, FontStyle.Regular);
            BackColor = Color.FromArgb(248, 249, 251);

            var title = new Label
            {
                Text = $"Antigravity IDE Token Stats  v{contract.Version}",
                Font = new Font("Microsoft YaHei UI", 13F, FontStyle.Bold),
                Location = new Point(20, 16),
                AutoSize = true
            };

            var subtitle = new Label
            {
                Text = "在 Antigravity IDE 底部状态栏添加会话统计、Token 用量、上下文与额度浮层（保留原始备份，支持无损卸载）。",
                ForeColor = Color.FromArgb(90, 98, 110),
                Location = new Point(20, 48),
                Size = new Size(520, 36)
            };

            var dirLabel = new Label
            {
                Text = "Antigravity IDE 安装目录：",
                Location = new Point(20, 94),
                AutoSize = true
            };

            _dirBox = new TextBox
            {
                Location = new Point(20, 118),
                Size = new Size(432, 26),
                Text = initialDir ?? IdePatcher.FindIdeDir() ?? string.Empty
            };
            _dirBox.TextChanged += (_, __) => RefreshStatus();

            var browseBtn = new Button
            {
                Text = "浏览...",
                Location = new Point(460, 116),
                Size = new Size(80, 29)
            };
            browseBtn.Click += OnBrowse;

            _statusLabel = new Label
            {
                Location = new Point(20, 154),
                Size = new Size(520, 24),
                ForeColor = Color.FromArgb(40, 48, 60)
            };

            _installBtn = new Button
            {
                Text = "安装 / 更新",
                Location = new Point(20, 188),
                Size = new Size(136, 34),
                BackColor = Color.FromArgb(37, 99, 235),
                ForeColor = Color.White,
                FlatStyle = FlatStyle.Flat
            };
            _installBtn.FlatAppearance.BorderSize = 0;
            _installBtn.Click += OnInstall;

            _uninstallBtn = new Button
            {
                Text = "卸载还原",
                Location = new Point(168, 188),
                Size = new Size(116, 34)
            };
            _uninstallBtn.Click += OnUninstall;

            _launchBtn = new Button
            {
                Text = "启动 IDE",
                Location = new Point(424, 188),
                Size = new Size(116, 34)
            };
            _launchBtn.Click += OnLaunch;

            _logBox = new TextBox
            {
                Location = new Point(20, 236),
                Size = new Size(520, 134),
                Multiline = true,
                ReadOnly = true,
                ScrollBars = ScrollBars.Vertical,
                BackColor = Color.White,
                Font = new Font("Consolas", 9F)
            };

            Controls.AddRange(new Control[]
            {
                title, subtitle, dirLabel, _dirBox, browseBtn,
                _statusLabel, _installBtn, _uninstallBtn, _launchBtn, _logBox
            });

            RefreshStatus();
        }

        private void AppendLog(string message)
        {
            if (!string.IsNullOrEmpty(_logBox.Text))
            {
                _logBox.AppendText(Environment.NewLine);
            }
            _logBox.AppendText($"[{DateTime.Now:HH:mm:ss}] {message}");
        }

        private void RefreshStatus()
        {
            IdeInspection info = IdePatcher.Inspect(_dirBox.Text, _contract);
            if (!info.IsValid)
            {
                _statusLabel.ForeColor = Color.FromArgb(180, 40, 40);
                _statusLabel.Text = "状态: " + info.Error;
                _installBtn.Enabled = false;
                _uninstallBtn.Enabled = false;
                _launchBtn.Enabled = false;
                return;
            }

            string runText = info.IsRunning ? "（检测到 IDE 正在运行，请先关闭）" : "";
            if (info.IsPatched)
            {
                _statusLabel.ForeColor = Color.FromArgb(22, 128, 60);
                _statusLabel.Text = "状态: 已安装" + runText;
            }
            else
            {
                _statusLabel.ForeColor = Color.FromArgb(37, 99, 235);
                _statusLabel.Text = "状态: 未安装（已识别有效 Antigravity IDE）" + runText;
            }

            _installBtn.Enabled = true;
            _uninstallBtn.Enabled = info.HasBackup;
            _launchBtn.Enabled = File.Exists(Path.Combine(info.InstallDir, "Antigravity IDE.exe"));
        }

        private void OnBrowse(object sender, EventArgs e)
        {
            using (var dlg = new FolderBrowserDialog())
            {
                dlg.Description = "选择包含 Antigravity IDE.exe 的安装目录";
                if (Directory.Exists(_dirBox.Text))
                {
                    dlg.SelectedPath = _dirBox.Text;
                }
                if (dlg.ShowDialog(this) == DialogResult.OK)
                {
                    _dirBox.Text = dlg.SelectedPath;
                }
            }
        }

        private void OnInstall(object sender, EventArgs e)
        {
            try
            {
                PatchResult res = IdePatcher.Install(_dirBox.Text, _contract, AppendLog);
                AppendLog($"安装完成: {res.InstallDir}");
                RefreshStatus();
                MessageBox.Show(this, "安装完成！现在可以启动 Antigravity IDE。", "安装成功", MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
            catch (Exception ex)
            {
                AppendLog("安装失败: " + ex.Message);
                RefreshStatus();
                MessageBox.Show(this, ex.Message, "安装失败", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        private void OnUninstall(object sender, EventArgs e)
        {
            try
            {
                PatchResult res = IdePatcher.Uninstall(_dirBox.Text, _contract, AppendLog);
                AppendLog(res.Restored ? $"已卸载还原: {res.InstallDir}" : "无需卸载还原。");
                RefreshStatus();
                MessageBox.Show(this, "已卸载并还原原始文件。", "卸载完成", MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
            catch (Exception ex)
            {
                AppendLog("卸载失败: " + ex.Message);
                RefreshStatus();
                MessageBox.Show(this, ex.Message, "卸载失败", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        private void OnLaunch(object sender, EventArgs e)
        {
            string exe = Path.Combine(_dirBox.Text.Trim(), "Antigravity IDE.exe");
            if (!File.Exists(exe)) return;
            try
            {
                Process.Start(new ProcessStartInfo(exe) { UseShellExecute = true });
                AppendLog("已启动 Antigravity IDE。");
            }
            catch (Exception ex)
            {
                AppendLog("启动失败: " + ex.Message);
            }
        }
    }
}
