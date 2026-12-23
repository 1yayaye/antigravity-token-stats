using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using AntiTokenSetup.Models;
using AntiTokenSetup.Services;

namespace AntiTokenSetup.UI
{
    public sealed class MainForm : Form
    {
        private readonly ContractData _contract;
        private readonly string _initialDir;
        private readonly CancellationTokenSource _closeCts = new CancellationTokenSource();
        private bool _isChinese;
        private bool _isBusy;
        private bool _suppressProxySelectionEvent;
        private string _selectedProxyHost = "127.0.0.1";
        private string _syncedInstallPath = "";
        private InstallerCheckboxState _lastResolvedDefaults;

        private DesktopInstallInfo _currentInstall;
        private List<ProxyCandidate> _proxyCandidates = new List<ProxyCandidate>();

        // Structural panels
        private Panel _headerPanel;
        private Panel _headerDivider;
        private Panel _logoPanel;
        private BorderedPanel _componentsCard;
        private Panel _rowZh;
        private Panel _rowProxy;
        private Panel _div1;
        private Panel _proxyDrawer;
        private Panel _logPanel;
        private BorderedPanel _logBoxWrap;

        // Header controls
        private Label _lblTitle;
        private Label _lblSubtitle;
        private Label _lblStatusBadge;
        private Button _btnLang;

        // Path section
        private Label _lblPathHeading;
        private Label _lblPathMeta;
        private ComboBox _cmbPath;
        private Button _btnBrowse;
        private Button _btnRescan;
        private Label _lblInstallDetails;

        // Components & Proxy section
        private Label _lblComponentsHeading;
        private Label _lblComponentsMeta;
        private CheckBox _chkZhPack;
        private Label _lblZhDesc;
        private CheckBox _chkEnableProxy;
        private Label _lblProxyDesc;
        private Label _lblDetectedProxy;
        private ComboBox _cmbProxies;
        private Label _lblProtocol;
        private RadioButton _rbSocks5;
        private RadioButton _rbHttp;
        private Label _lblPort;
        private NumericUpDown _numPort;
        private Button _btnTestProxy;
        private Label _lblProxyTestResult;
        private Label _lblOptionalHint;

        // Actions & Log
        private Button _btnInstall;
        private Button _btnProxyOnly;
        private Button _btnUninstall;
        private CheckBox _chkLaunchAfter;
        private ProgressBar _progressBar;
        private TextBox _txtLog;

        private static class Palette
        {
            public static readonly Color WindowBg = Color.FromArgb(255, 255, 255);
            public static readonly Color SurfaceBg = Color.FromArgb(246, 248, 251);
            public static readonly Color ElevatedBg = Color.FromArgb(238, 242, 247);
            public static readonly Color InputBg = Color.FromArgb(255, 255, 255);
            public static readonly Color Border = Color.FromArgb(226, 232, 240);
            public static readonly Color BorderStrong = Color.FromArgb(203, 213, 225);
            public static readonly Color TextPrimary = Color.FromArgb(17, 24, 39);
            public static readonly Color TextSecondary = Color.FromArgb(71, 85, 105);
            public static readonly Color TextMuted = Color.FromArgb(100, 116, 139);
            public static readonly Color Accent = Color.FromArgb(37, 99, 235);
            public static readonly Color AccentHover = Color.FromArgb(29, 78, 216);
            public static readonly Color OkText = Color.FromArgb(15, 118, 110);
            public static readonly Color OkBg = Color.FromArgb(224, 242, 241);
            public static readonly Color WarnText = Color.FromArgb(180, 83, 9);
            public static readonly Color WarnBg = Color.FromArgb(254, 243, 199);
            public static readonly Color DangerText = Color.FromArgb(220, 38, 38);
            public static readonly Color DangerBg = Color.FromArgb(254, 226, 226);
        }

        private sealed class BorderedPanel : Panel
        {
            public Color BorderColor { get; set; } = Palette.Border;

            public BorderedPanel()
            {
                SetStyle(ControlStyles.ResizeRedraw | ControlStyles.OptimizedDoubleBuffer | ControlStyles.AllPaintingInWmPaint, true);
            }

            protected override void OnPaint(PaintEventArgs e)
            {
                base.OnPaint(e);
                using (var pen = new Pen(BorderColor, 1f))
                {
                    e.Graphics.DrawRectangle(pen, 0, 0, ClientSize.Width - 1, ClientSize.Height - 1);
                }
            }
        }

        public MainForm(ContractData contract, string initialDir = null)
        {
            _contract = contract;
            _initialDir = initialDir;
            _isChinese = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName.Equals("zh", StringComparison.OrdinalIgnoreCase);

            InitializeComponent();
            ApplyLocalization();
            ApplyTheme();
        }

        private const int WS_EX_COMPOSITED = 0x02000000;
        private const int ASFW_ANY = -1;
        private const int SW_SHOW = 5;
        private const int SW_RESTORE = 9;

        [DllImport("user32.dll")]
        private static extern bool AllowSetForegroundWindow(int dwProcessId);

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        private static extern bool IsIconic(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            base.OnFormClosing(e);
            if (!e.Cancel)
            {
                try { _closeCts.Cancel(); } catch { }
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                _closeCts.Dispose();
            }
            base.Dispose(disposing);
        }

        protected override CreateParams CreateParams
        {
            get
            {
                var cp = base.CreateParams;
                cp.ExStyle |= WS_EX_COMPOSITED;
                return cp;
            }
        }

        private void InitializeComponent()
        {
            SuspendLayout();

            AutoScaleDimensions = new SizeF(96F, 96F);
            AutoScaleMode = AutoScaleMode.Dpi;
            Font = new Font("Microsoft YaHei UI", 9.25f, FontStyle.Regular, GraphicsUnit.Point);
            ClientSize = new Size(736, 700);
            MinimumSize = new Size(680, 560);
            StartPosition = FormStartPosition.CenterScreen;
            FormBorderStyle = FormBorderStyle.Sizable;
            MaximizeBox = true;
            DoubleBuffered = true;

            var rootLayout = new TableLayoutPanel
            {
                Dock = DockStyle.Fill,
                ColumnCount = 1,
                RowCount = 4,
                Margin = new Padding(0),
                Padding = new Padding(0)
            };
            rootLayout.RowStyles.Add(new RowStyle(SizeType.AutoSize)); // Header
            rootLayout.RowStyles.Add(new RowStyle(SizeType.Absolute, 1f)); // Divider
            rootLayout.RowStyles.Add(new RowStyle(SizeType.AutoSize)); // Main content
            rootLayout.RowStyles.Add(new RowStyle(SizeType.Percent, 100f)); // Bottom log console

            // 1. Header
            _headerPanel = new Panel
            {
                Dock = DockStyle.Top,
                AutoSize = true,
                Padding = new Padding(22, 16, 22, 14),
                Margin = new Padding(0)
            };

            var headerTable = new TableLayoutPanel
            {
                Dock = DockStyle.Top,
                AutoSize = true,
                ColumnCount = 4,
                Margin = new Padding(0)
            };
            headerTable.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            headerTable.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
            headerTable.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            headerTable.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));

            _logoPanel = new Panel
            {
                Size = new Size(38, 38),
                Margin = new Padding(0, 1, 12, 0)
            };
            _logoPanel.Paint += LogoPanel_Paint;

            var titleStack = new FlowLayoutPanel
            {
                FlowDirection = FlowDirection.TopDown,
                AutoSize = true,
                WrapContents = false,
                Margin = new Padding(0)
            };
            _lblTitle = new Label
            {
                AutoSize = true,
                Font = new Font(Font.FontFamily, 13f, FontStyle.Bold),
                Margin = new Padding(0, 0, 0, 2)
            };
            _lblSubtitle = new Label
            {
                AutoSize = true,
                Font = new Font(Font.FontFamily, 8.5f, FontStyle.Regular),
                Margin = new Padding(0)
            };
            titleStack.Controls.Add(_lblTitle);
            titleStack.Controls.Add(_lblSubtitle);

            _lblStatusBadge = new Label
            {
                AutoSize = true,
                Padding = new Padding(10, 5, 10, 5),
                Margin = new Padding(0, 6, 8, 0),
                Font = new Font(Font.FontFamily, 8.5f, FontStyle.Bold),
                TextAlign = ContentAlignment.MiddleCenter
            };

            _btnLang = CreateSecondaryButton(54, 29);
            _btnLang.Margin = new Padding(0, 4, 0, 0);
            _btnLang.Click += (_, __) =>
            {
                _isChinese = !_isChinese;
                ApplyLocalization();
                RefreshInstallStatusLabels();
                RefreshProxyComboBox(preferCandidateProtocol: false);
            };

            headerTable.Controls.Add(_logoPanel, 0, 0);
            headerTable.Controls.Add(titleStack, 1, 0);
            headerTable.Controls.Add(_lblStatusBadge, 2, 0);
            headerTable.Controls.Add(_btnLang, 3, 0);
            _headerPanel.Controls.Add(headerTable);

            _headerDivider = new Panel
            {
                Dock = DockStyle.Fill,
                Margin = new Padding(0)
            };

            // 2. Main Body
            var bodyPanel = new TableLayoutPanel
            {
                Dock = DockStyle.Top,
                AutoSize = true,
                ColumnCount = 1,
                RowCount = 3,
                Padding = new Padding(22, 16, 22, 14),
                Margin = new Padding(0)
            };
            bodyPanel.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
            bodyPanel.RowStyles.Add(new RowStyle(SizeType.AutoSize)); // Path section
            bodyPanel.RowStyles.Add(new RowStyle(SizeType.AutoSize)); // Components card
            bodyPanel.RowStyles.Add(new RowStyle(SizeType.AutoSize)); // Actions bar

            // 2a. Path Section
            var pathSection = new TableLayoutPanel
            {
                Dock = DockStyle.Top,
                AutoSize = true,
                ColumnCount = 3,
                RowCount = 3,
                Margin = new Padding(0, 0, 0, 14)
            };
            pathSection.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
            pathSection.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            pathSection.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));

            var pathHead = new TableLayoutPanel
            {
                Dock = DockStyle.Fill,
                AutoSize = true,
                ColumnCount = 2,
                Margin = new Padding(0, 0, 0, 6)
            };
            pathHead.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
            pathHead.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));

            _lblPathHeading = new Label
            {
                AutoSize = true,
                Font = new Font(Font.FontFamily, 9.5f, FontStyle.Bold),
                Margin = new Padding(0)
            };
            _lblPathMeta = new Label
            {
                AutoSize = true,
                Font = new Font(Font.FontFamily, 8.25f, FontStyle.Regular),
                Anchor = AnchorStyles.Right,
                Margin = new Padding(0, 2, 0, 0)
            };
            pathHead.Controls.Add(_lblPathHeading, 0, 0);
            pathHead.Controls.Add(_lblPathMeta, 1, 0);

            _cmbPath = new ComboBox
            {
                Dock = DockStyle.Fill,
                DropDownStyle = ComboBoxStyle.DropDown,
                FlatStyle = FlatStyle.Standard,
                Font = new Font("Consolas", 9.25f, FontStyle.Regular),
                Margin = new Padding(0, 2, 8, 6)
            };
            _cmbPath.SelectedIndexChanged += (_, __) => InspectCurrentPathFromUi();
            _cmbPath.Leave += (_, __) => InspectCurrentPathFromUi();

            _btnBrowse = CreateSecondaryButton(80, 29);
            _btnBrowse.Margin = new Padding(0, 1, 6, 6);
            _btnBrowse.Click += BtnBrowse_Click;

            _btnRescan = CreateSecondaryButton(86, 29);
            _btnRescan.Margin = new Padding(0, 1, 0, 6);
            _btnRescan.Click += async (_, __) => await RunEnvironmentScanAsync();

            _lblInstallDetails = new Label
            {
                AutoSize = false,
                Dock = DockStyle.Fill,
                Height = 20,
                AutoEllipsis = true,
                Font = new Font(Font.FontFamily, 8.25f, FontStyle.Regular),
                TextAlign = ContentAlignment.MiddleLeft,
                Margin = new Padding(1, 0, 0, 0)
            };

            pathSection.Controls.Add(pathHead, 0, 0);
            pathSection.SetColumnSpan(pathHead, 3);
            pathSection.Controls.Add(_cmbPath, 0, 1);
            pathSection.Controls.Add(_btnBrowse, 1, 1);
            pathSection.Controls.Add(_btnRescan, 2, 1);
            pathSection.Controls.Add(_lblInstallDetails, 0, 2);
            pathSection.SetColumnSpan(_lblInstallDetails, 3);

            // 2b. Optional Components + Proxy Card
            var compSection = new TableLayoutPanel
            {
                Dock = DockStyle.Top,
                AutoSize = true,
                ColumnCount = 1,
                RowCount = 3,
                Margin = new Padding(0, 0, 0, 14)
            };
            compSection.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));

            var compHead = new TableLayoutPanel
            {
                Dock = DockStyle.Fill,
                AutoSize = true,
                ColumnCount = 2,
                Margin = new Padding(0, 0, 0, 6)
            };
            compHead.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
            compHead.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));

            _lblComponentsHeading = new Label
            {
                AutoSize = true,
                Font = new Font(Font.FontFamily, 9.5f, FontStyle.Bold),
                Margin = new Padding(0)
            };
            _lblComponentsMeta = new Label
            {
                AutoSize = true,
                Font = new Font(Font.FontFamily, 8.25f, FontStyle.Regular),
                Anchor = AnchorStyles.Right,
                Margin = new Padding(0, 2, 0, 0)
            };
            compHead.Controls.Add(_lblComponentsHeading, 0, 0);
            compHead.Controls.Add(_lblComponentsMeta, 1, 0);

            _componentsCard = new BorderedPanel
            {
                Dock = DockStyle.Top,
                AutoSize = true,
                Padding = new Padding(1),
                Margin = new Padding(0)
            };

            var cardRows = new TableLayoutPanel
            {
                Dock = DockStyle.Top,
                AutoSize = true,
                ColumnCount = 1,
                RowCount = 4,
                Margin = new Padding(0),
                Padding = new Padding(0)
            };
            cardRows.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));

            _chkZhPack = new CheckBox { AutoSize = true, Checked = false, Font = new Font(Font.FontFamily, 9.25f, FontStyle.Bold), Margin = new Padding(0, 0, 0, 2), Cursor = Cursors.Hand };
            _chkEnableProxy = new CheckBox { AutoSize = true, Checked = false, Font = new Font(Font.FontFamily, 9.25f, FontStyle.Bold), Margin = new Padding(0, 0, 0, 2), Cursor = Cursors.Hand };
            (_rowZh, _lblZhDesc) = CreateOptionRow(_chkZhPack);
            _div1 = new Panel { Dock = DockStyle.Top, Height = 1, Margin = new Padding(0) };
            (_rowProxy, _lblProxyDesc) = CreateOptionRow(_chkEnableProxy);
            _chkEnableProxy.CheckedChanged += (_, __) => UpdateProxyInputsEnabled();

            // Proxy collapsible drawer inside the card
            _proxyDrawer = new Panel
            {
                Dock = DockStyle.Top,
                AutoSize = true,
                Padding = new Padding(28, 8, 14, 8),
                Margin = new Padding(0),
                Visible = false
            };

            var proxyTable = new TableLayoutPanel
            {
                Dock = DockStyle.Top,
                AutoSize = true,
                AutoSizeMode = AutoSizeMode.GrowAndShrink,
                ColumnCount = 2,
                RowCount = 3,
                Margin = new Padding(0),
                Padding = new Padding(0)
            };
            proxyTable.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            proxyTable.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
            proxyTable.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            proxyTable.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            proxyTable.RowStyles.Add(new RowStyle(SizeType.AutoSize));

            _lblDetectedProxy = new Label
            {
                AutoSize = true,
                Anchor = AnchorStyles.Left,
                Font = new Font(Font.FontFamily, 8.5f, FontStyle.Regular),
                Margin = new Padding(0, 5, 10, 6)
            };
            _cmbProxies = new ComboBox
            {
                Dock = DockStyle.Fill,
                DropDownStyle = ComboBoxStyle.DropDownList,
                FlatStyle = FlatStyle.Standard,
                Font = new Font("Consolas", 9f, FontStyle.Regular),
                Margin = new Padding(0, 2, 0, 6)
            };
            _cmbProxies.SelectedIndexChanged += CmbProxies_SelectedIndexChanged;

            _lblProtocol = new Label
            {
                AutoSize = true,
                Anchor = AnchorStyles.Left,
                Font = new Font(Font.FontFamily, 8.5f, FontStyle.Regular),
                Margin = new Padding(0, 4, 10, 2)
            };

            var protoRow = new TableLayoutPanel
            {
                Dock = DockStyle.Top,
                AutoSize = true,
                AutoSizeMode = AutoSizeMode.GrowAndShrink,
                ColumnCount = 6,
                RowCount = 1,
                Margin = new Padding(0),
                Padding = new Padding(0)
            };
            protoRow.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            protoRow.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            protoRow.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            protoRow.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            protoRow.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
            protoRow.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            protoRow.RowStyles.Add(new RowStyle(SizeType.AutoSize));

            _rbSocks5 = new RadioButton { Text = "SOCKS5", AutoSize = true, Checked = true, Anchor = AnchorStyles.Left, Margin = new Padding(0, 4, 14, 2) };
            _rbHttp = new RadioButton { Text = "HTTP", AutoSize = true, Anchor = AnchorStyles.Left, Margin = new Padding(0, 4, 18, 2) };
            _rbSocks5.CheckedChanged += (_, __) => { if (!_suppressProxySelectionEvent) _lblProxyTestResult.Text = ""; };
            _rbHttp.CheckedChanged += (_, __) => { if (!_suppressProxySelectionEvent) _lblProxyTestResult.Text = ""; };

            _lblPort = new Label
            {
                AutoSize = true,
                Anchor = AnchorStyles.Left,
                Font = new Font(Font.FontFamily, 8.5f, FontStyle.Regular),
                Margin = new Padding(0, 5, 6, 2)
            };
            _numPort = new NumericUpDown
            {
                Minimum = 1,
                Maximum = 65535,
                Value = 7890,
                Width = 82,
                Anchor = AnchorStyles.Left,
                BorderStyle = BorderStyle.FixedSingle,
                Font = new Font("Consolas", 9f, FontStyle.Regular),
                Margin = new Padding(0, 2, 10, 2)
            };
            _numPort.ValueChanged += (_, __) => OnManualPortChanged();

            _btnTestProxy = CreateSecondaryButton(92, 27);
            _btnTestProxy.Anchor = AnchorStyles.Right;
            _btnTestProxy.Margin = new Padding(0, 1, 0, 1);
            _btnTestProxy.Click += BtnTestProxy_Click;

            protoRow.Controls.Add(_rbSocks5, 0, 0);
            protoRow.Controls.Add(_rbHttp, 1, 0);
            protoRow.Controls.Add(_lblPort, 2, 0);
            protoRow.Controls.Add(_numPort, 3, 0);
            protoRow.Controls.Add(_btnTestProxy, 5, 0);

            _lblProxyTestResult = new Label
            {
                AutoSize = false,
                Dock = DockStyle.Fill,
                Height = 19,
                AutoEllipsis = true,
                Font = new Font(Font.FontFamily, 8.25f, FontStyle.Regular),
                TextAlign = ContentAlignment.MiddleLeft,
                Margin = new Padding(0, 4, 0, 0)
            };

            proxyTable.Controls.Add(_lblDetectedProxy, 0, 0);
            proxyTable.Controls.Add(_cmbProxies, 1, 0);
            proxyTable.Controls.Add(_lblProtocol, 0, 1);
            proxyTable.Controls.Add(protoRow, 1, 1);
            proxyTable.Controls.Add(_lblProxyTestResult, 0, 2);
            proxyTable.SetColumnSpan(_lblProxyTestResult, 2);
            _proxyDrawer.Controls.Add(proxyTable);

            cardRows.Controls.Add(_rowZh, 0, 0);
            cardRows.Controls.Add(_div1, 0, 1);
            cardRows.Controls.Add(_rowProxy, 0, 2);
            cardRows.Controls.Add(_proxyDrawer, 0, 3);
            _componentsCard.Controls.Add(cardRows);

            _lblOptionalHint = new Label
            {
                AutoSize = true,
                Font = new Font(Font.FontFamily, 8.25f, FontStyle.Regular),
                Margin = new Padding(2, 6, 0, 0)
            };

            compSection.Controls.Add(compHead, 0, 0);
            compSection.Controls.Add(_componentsCard, 0, 1);
            compSection.Controls.Add(_lblOptionalHint, 0, 2);

            // 2c. Actions Row
            var actionsTable = new TableLayoutPanel
            {
                Dock = DockStyle.Top,
                AutoSize = true,
                ColumnCount = 2,
                RowCount = 1,
                Margin = new Padding(0)
            };
            actionsTable.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
            actionsTable.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));

            var btnFlow = new FlowLayoutPanel
            {
                AutoSize = true,
                WrapContents = false,
                Margin = new Padding(0)
            };

            _btnInstall = new Button
            {
                AutoSize = true,
                MinimumSize = new Size(146, 36),
                FlatStyle = FlatStyle.Flat,
                Font = new Font(Font.FontFamily, 9.25f, FontStyle.Bold),
                Margin = new Padding(0, 0, 8, 0),
                Padding = new Padding(10, 0, 10, 0),
                Cursor = Cursors.Hand
            };
            _btnInstall.FlatAppearance.BorderSize = 0;
            _btnInstall.Click += async (_, __) => await ExecuteInstallOrUpdateAsync();

            _btnProxyOnly = CreateSecondaryButton(112, 36);
            _btnProxyOnly.Margin = new Padding(0, 0, 8, 0);
            _btnProxyOnly.Click += async (_, __) => await ExecuteProxyOnlyAsync();

            _btnUninstall = CreateSecondaryButton(128, 36);
            _btnUninstall.Margin = new Padding(0);
            _btnUninstall.Click += async (_, __) => await ExecuteUninstallAsync();

            btnFlow.Controls.Add(_btnInstall);
            btnFlow.Controls.Add(_btnProxyOnly);
            btnFlow.Controls.Add(_btnUninstall);

            _chkLaunchAfter = new CheckBox
            {
                AutoSize = true,
                Checked = true,
                Anchor = AnchorStyles.Right,
                Margin = new Padding(8, 8, 0, 0),
                Cursor = Cursors.Hand
            };

            actionsTable.Controls.Add(btnFlow, 0, 0);
            actionsTable.Controls.Add(_chkLaunchAfter, 1, 0);

            bodyPanel.Controls.Add(pathSection, 0, 0);
            bodyPanel.Controls.Add(compSection, 0, 1);
            bodyPanel.Controls.Add(actionsTable, 0, 2);

            // 3. Bottom Log Console
            _logPanel = new Panel
            {
                Dock = DockStyle.Fill,
                Padding = new Padding(22, 12, 22, 16),
                Margin = new Padding(0)
            };

            var logLayout = new TableLayoutPanel
            {
                Dock = DockStyle.Fill,
                ColumnCount = 1,
                RowCount = 2,
                Margin = new Padding(0)
            };
            logLayout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            logLayout.RowStyles.Add(new RowStyle(SizeType.Percent, 100f));

            _progressBar = new ProgressBar
            {
                Dock = DockStyle.Top,
                Height = 6,
                Style = ProgressBarStyle.Continuous,
                Margin = new Padding(0, 0, 0, 8)
            };

            _logBoxWrap = new BorderedPanel
            {
                Dock = DockStyle.Fill,
                Padding = new Padding(1),
                Margin = new Padding(0)
            };

            _txtLog = new TextBox
            {
                Dock = DockStyle.Fill,
                Multiline = true,
                ReadOnly = true,
                ScrollBars = ScrollBars.Vertical,
                Font = new Font("Consolas", 8.75f),
                BorderStyle = BorderStyle.None
            };
            _logBoxWrap.Controls.Add(_txtLog);

            logLayout.Controls.Add(_progressBar, 0, 0);
            logLayout.Controls.Add(_logBoxWrap, 0, 1);
            _logPanel.Controls.Add(logLayout);

            rootLayout.Controls.Add(_headerPanel, 0, 0);
            rootLayout.Controls.Add(_headerDivider, 0, 1);
            rootLayout.Controls.Add(bodyPanel, 0, 2);
            rootLayout.Controls.Add(_logPanel, 0, 3);

            Controls.Add(rootLayout);
            ResumeLayout(false);
            PerformLayout();

            Shown += (_, __) =>
            {
                EnsureLogAreaFitsScreen();
                BeginInvoke(new Action(async () => await RunEnvironmentScanAsync()));
            };
        }

        private void EnsureLogAreaFitsScreen()
        {
            if (IsDisposed || Disposing || WindowState != FormWindowState.Normal) return;
            var workArea = Screen.FromControl(this).WorkingArea;
            int minLogHeight = (int)Math.Round(116 * (DeviceDpi / 96.0));
            int neededClientHeight = _logPanel.Top + minLogHeight;
            int maxClientHeight = Math.Max(460, workArea.Height - (Height - ClientSize.Height) - 24);
            int maxClientWidth = Math.Max(640, workArea.Width - (Width - ClientSize.Width) - 24);

            int targetWidth = Math.Min(ClientSize.Width, maxClientWidth);
            int targetHeight = Math.Min(Math.Max(ClientSize.Height, neededClientHeight), maxClientHeight);

            if (targetWidth != ClientSize.Width || targetHeight != ClientSize.Height)
            {
                ClientSize = new Size(targetWidth, targetHeight);
                int left = Math.Max(workArea.Left, Math.Min(Left, workArea.Right - Width));
                int top = Math.Max(workArea.Top, Math.Min(Top, workArea.Bottom - Height));
                Location = new Point(left, top);
            }
        }

        private Button CreateSecondaryButton(int minWidth, int height)
        {
            var btn = new Button
            {
                AutoSize = true,
                MinimumSize = new Size(minWidth, height),
                FlatStyle = FlatStyle.Flat,
                Font = new Font(Font.FontFamily, 8.75f, FontStyle.Regular),
                Padding = new Padding(8, 0, 8, 0),
                Cursor = Cursors.Hand
            };
            btn.FlatAppearance.BorderSize = 1;
            return btn;
        }

        private (Panel row, Label desc) CreateOptionRow(CheckBox chk)
        {
            var row = new Panel
            {
                Dock = DockStyle.Top,
                AutoSize = true,
                Padding = new Padding(14, 9, 14, 9),
                Margin = new Padding(0)
            };

            var stack = new TableLayoutPanel
            {
                Dock = DockStyle.Top,
                AutoSize = true,
                ColumnCount = 1,
                RowCount = 2,
                Margin = new Padding(0)
            };
            stack.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));

            var desc = new Label
            {
                AutoSize = true,
                Font = new Font(Font.FontFamily, 8.25f, FontStyle.Regular),
                Margin = new Padding(18, 0, 0, 0),
                Cursor = Cursors.Hand
            };
            desc.Click += (_, __) => { if (chk.Enabled) chk.Checked = !chk.Checked; };

            stack.Controls.Add(chk, 0, 0);
            stack.Controls.Add(desc, 0, 1);
            row.Controls.Add(stack);
            return (row, desc);
        }

        private void LogoPanel_Paint(object sender, PaintEventArgs e)
        {
            var g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            var rect = new Rectangle(0, 0, _logoPanel.Width - 1, _logoPanel.Height - 1);
            using (var path = CreateRoundedRect(rect, 9))
            using (var bg = new SolidBrush(Palette.Accent))
            {
                g.FillPath(bg, path);
            }
            // Geometric "A" emblem matching the HTML preview
            var pts = new[]
            {
                new PointF(19f, 8f),
                new PointF(29f, 29f),
                new PointF(24.5f, 29f),
                new PointF(19f, 17.2f),
                new PointF(13.5f, 29f),
                new PointF(9f, 29f)
            };
            using (var fg = new SolidBrush(Color.White))
            {
                g.FillPolygon(fg, pts);
            }
        }

        private static GraphicsPath CreateRoundedRect(Rectangle bounds, int radius)
        {
            int d = radius * 2;
            var path = new GraphicsPath();
            path.AddArc(bounds.X, bounds.Y, d, d, 180, 90);
            path.AddArc(bounds.Right - d, bounds.Y, d, d, 270, 90);
            path.AddArc(bounds.Right - d, bounds.Bottom - d, d, d, 0, 90);
            path.AddArc(bounds.X, bounds.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }

        private void ApplyTheme()
        {
            SuspendLayout();
            try
            {
                BackColor = Palette.WindowBg;
                ForeColor = Palette.TextPrimary;

                _headerPanel.BackColor = Palette.WindowBg;
                _headerDivider.BackColor = Palette.Border;
                _lblTitle.ForeColor = Palette.TextPrimary;
                _lblSubtitle.ForeColor = Palette.TextMuted;
                _logoPanel.Invalidate();

                _lblPathHeading.ForeColor = Palette.TextPrimary;
                _lblPathMeta.ForeColor = Palette.TextMuted;
                _lblInstallDetails.ForeColor = Palette.TextSecondary;

                _lblComponentsHeading.ForeColor = Palette.TextPrimary;
                _lblComponentsMeta.ForeColor = Palette.TextMuted;
                _componentsCard.BackColor = Palette.SurfaceBg;
                _componentsCard.BorderColor = Palette.Border;
                _componentsCard.Invalidate();

                _rowZh.BackColor = Palette.SurfaceBg;
                _rowProxy.BackColor = Palette.SurfaceBg;
                _div1.BackColor = Palette.Border;
                _proxyDrawer.BackColor = Palette.WindowBg;

                _chkZhPack.ForeColor = Palette.TextPrimary;
                _lblZhDesc.ForeColor = Palette.TextSecondary;
                _chkEnableProxy.ForeColor = Palette.TextPrimary;
                _lblProxyDesc.ForeColor = Palette.TextSecondary;

                _lblDetectedProxy.ForeColor = Palette.TextSecondary;
                _lblProtocol.ForeColor = Palette.TextSecondary;
                _lblPort.ForeColor = Palette.TextSecondary;
                _rbSocks5.ForeColor = Palette.TextPrimary;
                _rbHttp.ForeColor = Palette.TextPrimary;
                _lblOptionalHint.ForeColor = Palette.TextMuted;
                _chkLaunchAfter.ForeColor = Palette.TextSecondary;

                _cmbPath.BackColor = Palette.InputBg;
                _cmbPath.ForeColor = Palette.TextPrimary;
                _cmbProxies.BackColor = Palette.InputBg;
                _cmbProxies.ForeColor = Palette.TextPrimary;
                _numPort.BackColor = Palette.InputBg;
                _numPort.ForeColor = Palette.TextPrimary;

                StyleSecondaryButton(_btnLang);
                StyleSecondaryButton(_btnBrowse);
                StyleSecondaryButton(_btnRescan);
                StyleSecondaryButton(_btnTestProxy);
                StyleSecondaryButton(_btnProxyOnly);

                _btnInstall.BackColor = Palette.Accent;
                _btnInstall.ForeColor = Color.White;
                _btnInstall.FlatAppearance.MouseOverBackColor = Palette.AccentHover;
                _btnInstall.FlatAppearance.MouseDownBackColor = Palette.Accent;

                _btnUninstall.BackColor = Palette.WindowBg;
                _btnUninstall.ForeColor = Palette.DangerText;
                _btnUninstall.FlatAppearance.BorderColor = Palette.Border;
                _btnUninstall.FlatAppearance.MouseOverBackColor = Palette.DangerBg;

                _logPanel.BackColor = Palette.SurfaceBg;
                _logBoxWrap.BackColor = Palette.WindowBg;
                _logBoxWrap.BorderColor = Palette.Border;
                _logBoxWrap.Invalidate();
                _txtLog.BackColor = Palette.WindowBg;
                _txtLog.ForeColor = Palette.TextSecondary;

                if (_currentInstall == null)
                {
                    _lblStatusBadge.BackColor = Palette.ElevatedBg;
                    _lblStatusBadge.ForeColor = Palette.TextSecondary;
                }
            }
            finally
            {
                ResumeLayout(true);
            }
        }

        private static void StyleSecondaryButton(Button btn)
        {
            btn.BackColor = Palette.SurfaceBg;
            btn.ForeColor = Palette.TextPrimary;
            btn.FlatAppearance.BorderColor = Palette.BorderStrong;
            btn.FlatAppearance.MouseOverBackColor = Palette.ElevatedBg;
        }

        private string T(string zh, string en) => _isChinese ? zh : en;

        private void ApplyLocalization()
        {
            SuspendLayout();
            try
            {
            Text = T(
                $"Antigravity Token Stats 安装向导 v{_contract.Version}",
                $"Antigravity Token Stats Setup v{_contract.Version}");
            _lblTitle.Text = "Antigravity Token Stats";
            _lblSubtitle.Text = T(
                $"桌面端零依赖安装向导 · v{_contract.Version}",
                $"Standalone Desktop Installer · v{_contract.Version}");
            _btnLang.Text = _isChinese ? "EN" : "中文";

            _lblPathHeading.Text = T("Antigravity 桌面端位置", "Antigravity Desktop Location");
            _lblPathMeta.Text = T("自动识别本机安装目录", "Auto-detected installation folder");
            _btnBrowse.Text = T("浏览...", "Browse...");
            _btnRescan.Text = T("重新扫描", "Rescan");

            _lblComponentsHeading.Text = T("可选组件与代理配置", "Optional Components & Proxy");
            _lblComponentsMeta.Text = T("按勾选状态安装或更新", "Applied strictly by checked items");

            _chkZhPack.Text = T("中文翻译包", "Chinese Translation Pack");
            _lblZhDesc.Text = T(
                "汉化桌面端宿主界面与 Token 统计面板文案；不勾选则保持英文。",
                "Localizes the Antigravity UI and stats dashboard; stays English when unchecked.");

            _chkEnableProxy.Text = T("本地进程代理", "Local Process Proxy");
            _lblProxyDesc.Text = T(
                "注入本机 SOCKS5 / HTTP 代理支持，解决地区限制与接口直连问题。",
                "Injects local SOCKS5 / HTTP proxy routing for API connectivity.");

            _lblDetectedProxy.Text = T("本机代理:", "Local Proxy:");
            _lblProtocol.Text = T("协议与端口:", "Protocol / Port:");
            _lblPort.Text = T("端口:", "Port:");
            _btnTestProxy.Text = T("测试连通性", "Test Proxy");

            _lblOptionalHint.Text = T(
                "提示：更新已有组件时请保持对应选项勾选；取消勾选将不会安装或会移除该可选模块。",
                "Note: Keep optional components checked when updating so they stay installed and up to date.");

            if (_currentInstall == null)
            {
                _lblStatusBadge.Text = "● " + T("扫描中...", "Scanning...");
                _lblInstallDetails.Text = T("正在检测本机 Antigravity 安装目录与代理端口...", "Detecting Antigravity Desktop and local proxy ports...");
            }

            UpdateInstallButtonText();
            _btnProxyOnly.Text = T("仅更新代理", "Update Proxy Only");
            _btnUninstall.Text = T("卸载 / 还原出厂", "Uninstall / Restore Factory");
            _chkLaunchAfter.Text = T("完成后启动并自动关闭", "Launch & close when done");
            }
            finally
            {
                ResumeLayout(true);
            }
        }

        private void UpdateInstallButtonText()
        {
            if (_currentInstall != null && _currentInstall.HasAsar && !_currentInstall.IsPatched && _lastResolvedDefaults != null && _lastResolvedDefaults.RestoredFromSaved)
            {
                _btnInstall.Text = T("按上次配置一键重装", "Reapply Previous Setup");
            }
            else
            {
                _btnInstall.Text = T("安装 / 更新补丁", "Install / Update Patch");
            }
        }

        private void AppendLog(string message)
        {
            if (IsDisposed || Disposing) return;
            if (InvokeRequired)
            {
                if (!IsHandleCreated) return;
                try
                {
                    BeginInvoke(new Action<string>(AppendLog), message);
                }
                catch (ObjectDisposedException) { }
                return;
            }
            string ts = DateTime.Now.ToString("HH:mm:ss");
            _txtLog.AppendText($"[{ts}] {message}{Environment.NewLine}");
        }

        private void SetBusy(bool busy, bool lockControls = true)
        {
            if (IsDisposed || Disposing) return;
            _isBusy = busy;
            _progressBar.Style = busy ? ProgressBarStyle.Marquee : ProgressBarStyle.Continuous;
            _progressBar.Value = 0;

            if (!lockControls && busy)
            {
                return;
            }

            bool enabled = !busy;
            _cmbPath.Enabled = enabled;
            _btnBrowse.Enabled = enabled;
            _btnRescan.Enabled = enabled;
            _chkEnableProxy.Enabled = enabled;
            _chkZhPack.Enabled = enabled;
            _btnInstall.Enabled = enabled;
            _btnProxyOnly.Enabled = enabled;
            _btnUninstall.Enabled = enabled;
            _chkLaunchAfter.Enabled = enabled;
            UpdateProxyInputsEnabled();
        }

        private void UpdateProxyInputsEnabled()
        {
            bool checkedProxy = _chkEnableProxy.Checked;
            if (_proxyDrawer.Visible != checkedProxy)
            {
                SuspendLayout();
                _proxyDrawer.Visible = checkedProxy;
                ResumeLayout(true);
                EnsureLogAreaFitsScreen();
            }
            bool enabled = !_isBusy && checkedProxy;
            _cmbProxies.Enabled = enabled;
            _rbSocks5.Enabled = enabled;
            _rbHttp.Enabled = enabled;
            _numPort.Enabled = enabled;
            _btnTestProxy.Enabled = enabled;
        }

        private async Task RunEnvironmentScanAsync()
        {
            if (_isBusy) return;
            SetBusy(true, lockControls: false);
            _lblStatusBadge.Text = "● " + T("扫描中...", "Scanning...");
            _lblStatusBadge.BackColor = Palette.ElevatedBg;
            _lblStatusBadge.ForeColor = Palette.TextSecondary;
            try
            {
                AppendLog(T("正在扫描 Antigravity 桌面端与本机代理端口...", "Scanning Antigravity Desktop and local proxy ports..."));
                string currentPathText = _cmbPath.Text;
                var scanResult = await Task.Run(() =>
                {
                    var savedPrefs = PreferencesStore.LoadInstallerPreferences();
                    string preferred = !string.IsNullOrWhiteSpace(currentPathText)
                        ? currentPathText
                        : (!string.IsNullOrWhiteSpace(_initialDir) ? _initialDir : savedPrefs?.LastInstallDir);
                    var detected = EnvironmentDetector.DetectDesktopInstallations(_contract, preferred);
                    return (savedPrefs, preferred, detected);
                });
                if (IsDisposed || Disposing) return;

                string preferredDir = scanResult.preferred;
                var installs = scanResult.detected;

                _cmbPath.BeginUpdate();
                try
                {
                    _cmbPath.Items.Clear();
                    foreach (var item in installs)
                    {
                        _cmbPath.Items.Add(item.RootDir);
                    }
                }
                finally
                {
                    _cmbPath.EndUpdate();
                }

                if (installs.Count > 0)
                {
                    _currentInstall = installs[0];
                    _cmbPath.Text = _currentInstall.RootDir;
                    AppendLog(T(
                        $"已定位桌面端: {_currentInstall.RootDir} ({_currentInstall.Source})",
                        $"Found Desktop: {_currentInstall.RootDir} ({_currentInstall.Source})"));
                }
                else
                {
                    _currentInstall = null;
                    _cmbPath.Text = !string.IsNullOrWhiteSpace(preferredDir) && Directory.Exists(preferredDir)
                        ? preferredDir
                        : "";
                    AppendLog(T(
                        "未自动检测到 Antigravity 桌面端，请点击「浏览...」手动选择安装目录。",
                        "Antigravity Desktop not auto-detected. Use Browse... to locate it."));
                }

                RefreshInstallStatusLabels();
                SyncOptionalCheckboxesFromInstall(scanResult.savedPrefs);

                int existingPort = _lastResolvedDefaults != null && _lastResolvedDefaults.ProxyPort > 0
                    ? _lastResolvedDefaults.ProxyPort
                    : (_currentInstall?.ExistingProxyPort ?? 0);
                _proxyCandidates = await EnvironmentDetector.DetectLocalProxiesAsync(existingPort);
                if (IsDisposed || Disposing) return;

                if (_lastResolvedDefaults != null && _lastResolvedDefaults.ProxyPort > 0)
                {
                    _suppressProxySelectionEvent = true;
                    try
                    {
                        _numPort.Value = Math.Min(65535, Math.Max(1, _lastResolvedDefaults.ProxyPort));
                        _selectedProxyHost = string.IsNullOrWhiteSpace(_lastResolvedDefaults.ProxyHost)
                            ? "127.0.0.1"
                            : _lastResolvedDefaults.ProxyHost.Trim();
                        if (string.Equals(_lastResolvedDefaults.ProxyType, "http", StringComparison.OrdinalIgnoreCase))
                        {
                            _rbHttp.Checked = true;
                        }
                        else
                        {
                            _rbSocks5.Checked = true;
                        }
                    }
                    finally
                    {
                        _suppressProxySelectionEvent = false;
                    }
                    RefreshProxyComboBox(preferCandidateProtocol: false);
                }
                else
                {
                    RefreshProxyComboBox(preferCandidateProtocol: true);
                }

                if (_proxyCandidates.Count > 0)
                {
                    AppendLog(T(
                        $"探测到 {_proxyCandidates.Count} 个可用本地代理: {string.Join(", ", _proxyCandidates.Select(p => $"{p.Port}({p.ProtocolLabel})"))}",
                        $"Detected {_proxyCandidates.Count} local proxy candidate(s): {string.Join(", ", _proxyCandidates.Select(p => $"{p.Port}({p.ProtocolLabel})"))}"));
                }
                else
                {
                    AppendLog(T(
                        "未探测到运行中的本地代理端口；如需使用代理请手动填写端口，或取消勾选代理选项。",
                        "No active local proxy detected; enter port manually or uncheck proxy option."));
                }
            }
            catch (Exception ex)
            {
                AppendLog(T($"扫描异常: {ex.Message}", $"Scan error: {ex.Message}"));
            }
            finally
            {
                SetBusy(false);
            }
        }

        private void SyncOptionalCheckboxesFromInstall(InstallerPreferences preloadedPrefs = null)
        {
            var saved = preloadedPrefs ?? PreferencesStore.LoadInstallerPreferences();
            var resolved = PreferencesStore.ResolveCheckboxDefaults(_currentInstall, saved);
            _lastResolvedDefaults = resolved;

            SuspendLayout();
            try
            {
                _chkZhPack.Checked = resolved.ZhPack;
                _chkEnableProxy.Checked = resolved.EnableProxy;
                _chkLaunchAfter.Checked = resolved.LaunchAfter;
                _syncedInstallPath = _currentInstall?.RootDir ?? "";

                UpdateProxyInputsEnabled();
                UpdateInstallButtonText();
            }
            finally
            {
                ResumeLayout(true);
            }

            var enabledNames = new List<string>();
            if (resolved.ZhPack) enabledNames.Add(T("中文翻译包", "Zh-pack"));
            if (resolved.EnableProxy) enabledNames.Add(T("本地代理", "Proxy"));

            bool canOneClickReapply = _currentInstall != null && _currentInstall.HasAsar && !_currentInstall.IsPatched;
            if (resolved.RestoredFromSaved && canOneClickReapply && enabledNames.Count > 0)
            {
                AppendLog(T(
                    $"已自动载入上次安装配置（{string.Join("、", enabledNames)}），可直接一键重装。",
                    $"Restored previous setup ({string.Join(", ", enabledNames)}) for one-click reapply."));
            }
            else if (resolved.DetectedFromDisk && enabledNames.Count > 0)
            {
                AppendLog(T(
                    $"已检测到本机已安装组件（{string.Join("、", enabledNames)}），已默认勾选以同步更新。",
                    $"Detected installed components ({string.Join(", ", enabledNames)}); pre-checked for update."));
            }
        }

        private void InspectCurrentPathFromUi(bool forceSyncCheckboxes = false)
        {
            string pathText = _cmbPath.Text?.Trim();
            if (string.IsNullOrEmpty(pathText))
            {
                _currentInstall = null;
            }
            else
            {
                try
                {
                    _currentInstall = EnvironmentDetector.InspectDesktopDirectory(pathText, "Selected", _contract);
                }
                catch
                {
                    _currentInstall = null;
                }
            }
            RefreshInstallStatusLabels();

            string currentRoot = _currentInstall?.RootDir ?? "";
            if (forceSyncCheckboxes || !string.Equals(currentRoot, _syncedInstallPath, StringComparison.OrdinalIgnoreCase))
            {
                SyncOptionalCheckboxesFromInstall();
            }
        }

        private void RefreshInstallStatusLabels()
        {
            if (_currentInstall == null || !_currentInstall.HasAsar)
            {
                _lblStatusBadge.Text = T("未检测到客户端", "Not Found");
                _lblStatusBadge.BackColor = Palette.DangerBg;
                _lblStatusBadge.ForeColor = Palette.DangerText;
                _lblInstallDetails.Text = T(
                    "请选择包含 Antigravity.exe 与 resources\\app.asar 的安装目录。",
                    "Select the Antigravity folder containing Antigravity.exe and resources\\app.asar.");
                return;
            }

            string patchState = _currentInstall.IsPatched
                ? T("已注入看板", "Patched")
                : T("未打补丁", "Unpatched");
            string runState = _currentInstall.IsRunning
                ? T(" · 运行中", " · Running")
                : "";

            _lblStatusBadge.Text = "● " + patchState + runState;
            if (_currentInstall.IsPatched)
            {
                _lblStatusBadge.BackColor = Palette.OkBg;
                _lblStatusBadge.ForeColor = Palette.OkText;
            }
            else
            {
                _lblStatusBadge.BackColor = Palette.WarnBg;
                _lblStatusBadge.ForeColor = Palette.WarnText;
            }

            string backupText = _currentInstall.HasBackup ? T("有原厂备份", "Backup OK") : T("无备份", "No Backup");
            string existingHost = string.IsNullOrWhiteSpace(_currentInstall.ExistingProxyHost) ? "127.0.0.1" : _currentInstall.ExistingProxyHost;
            string proxyText = _currentInstall.ProxyInstalled
                ? T(
                    $"已配置 ({_currentInstall.ExistingProxyType}://{existingHost}:{_currentInstall.ExistingProxyPort})",
                    $"Configured ({_currentInstall.ExistingProxyType}://{existingHost}:{_currentInstall.ExistingProxyPort})")
                : T("未配置", "Not Configured");
            string zhPackText = _currentInstall.ZhPackInstalled ? T("已安装", "Installed") : T("未安装", "Not Installed");
            string permText = _currentInstall.NeedsElevation ? T(" · 需要管理员权限", " · Needs Admin") : "";

            _lblInstallDetails.Text = T(
                $"app.asar 正常 · {backupText} · 代理: {proxyText} · 翻译包: {zhPackText}{permText}",
                $"app.asar Found · {backupText} · Proxy: {proxyText} · Zh-pack: {zhPackText}{permText}");
        }

        private void RefreshProxyComboBox(bool preferCandidateProtocol = true)
        {
            _suppressProxySelectionEvent = true;
            try
            {
                int prevSelectedPort = (int)_numPort.Value;
                _cmbProxies.Items.Clear();

                foreach (var candidate in _proxyCandidates)
                {
                    _cmbProxies.Items.Add(candidate.DisplayText);
                }
                _cmbProxies.Items.Add(T("手动指定端口...", "Manual port..."));

                if (_proxyCandidates.Count > 0)
                {
                    int matchIdx = _proxyCandidates.FindIndex(c => c.Port == prevSelectedPort);
                    if (matchIdx >= 0)
                    {
                        _cmbProxies.SelectedIndex = matchIdx;
                        var chosen = _proxyCandidates[matchIdx];
                        _selectedProxyHost = string.IsNullOrWhiteSpace(chosen.Host) ? "127.0.0.1" : chosen.Host;
                        if (preferCandidateProtocol)
                        {
                            if (chosen.SupportsSocks5) _rbSocks5.Checked = true;
                            else if (chosen.SupportsHttp) _rbHttp.Checked = true;
                        }
                    }
                    else if (!preferCandidateProtocol)
                    {
                        _cmbProxies.SelectedIndex = _cmbProxies.Items.Count - 1;
                    }
                    else
                    {
                        _cmbProxies.SelectedIndex = 0;
                        var chosen = _proxyCandidates[0];
                        _numPort.Value = Math.Min(65535, Math.Max(1, chosen.Port));
                        _selectedProxyHost = string.IsNullOrWhiteSpace(chosen.Host) ? "127.0.0.1" : chosen.Host;
                        if (chosen.SupportsSocks5) _rbSocks5.Checked = true;
                        else if (chosen.SupportsHttp) _rbHttp.Checked = true;
                    }
                }
                else
                {
                    _cmbProxies.SelectedIndex = _cmbProxies.Items.Count - 1;
                    if (preferCandidateProtocol)
                    {
                        _selectedProxyHost = "127.0.0.1";
                    }
                }
            }
            finally
            {
                _suppressProxySelectionEvent = false;
            }
        }

        private void OnManualPortChanged()
        {
            if (_suppressProxySelectionEvent) return;
            _suppressProxySelectionEvent = true;
            try
            {
                int port = (int)_numPort.Value;
                int matchIdx = _proxyCandidates.FindIndex(c => c.Port == port);
                if (matchIdx >= 0)
                {
                    _cmbProxies.SelectedIndex = matchIdx;
                    var chosen = _proxyCandidates[matchIdx];
                    _selectedProxyHost = string.IsNullOrWhiteSpace(chosen.Host) ? "127.0.0.1" : chosen.Host;
                }
                else if (_cmbProxies.Items.Count > 0)
                {
                    _cmbProxies.SelectedIndex = _cmbProxies.Items.Count - 1;
                    _selectedProxyHost = "127.0.0.1";
                }
                _lblProxyTestResult.Text = "";
            }
            finally
            {
                _suppressProxySelectionEvent = false;
            }
        }

        private void CmbProxies_SelectedIndexChanged(object sender, EventArgs e)
        {
            if (_suppressProxySelectionEvent) return;
            _suppressProxySelectionEvent = true;
            try
            {
                int idx = _cmbProxies.SelectedIndex;
                if (idx >= 0 && idx < _proxyCandidates.Count)
                {
                    var c = _proxyCandidates[idx];
                    _numPort.Value = Math.Min(65535, Math.Max(1, c.Port));
                    _selectedProxyHost = string.IsNullOrWhiteSpace(c.Host) ? "127.0.0.1" : c.Host;
                    if (c.SupportsSocks5) _rbSocks5.Checked = true;
                    else if (c.SupportsHttp) _rbHttp.Checked = true;
                }
                else
                {
                    _selectedProxyHost = "127.0.0.1";
                }
                _lblProxyTestResult.Text = "";
            }
            finally
            {
                _suppressProxySelectionEvent = false;
            }
        }

        private void BtnBrowse_Click(object sender, EventArgs e)
        {
            using (var dlg = new FolderBrowserDialog())
            {
                dlg.Description = T(
                    "选择 Antigravity 桌面端安装目录（包含 Antigravity.exe）",
                    "Select Antigravity Desktop installation folder (containing Antigravity.exe)");
                if (!string.IsNullOrWhiteSpace(_cmbPath.Text) && Directory.Exists(_cmbPath.Text))
                {
                    dlg.SelectedPath = _cmbPath.Text;
                }
                if (dlg.ShowDialog(this) == DialogResult.OK)
                {
                    _cmbPath.Text = dlg.SelectedPath;
                    InspectCurrentPathFromUi();
                }
            }
        }

        private async void BtnTestProxy_Click(object sender, EventArgs e)
        {
            if (_isBusy) return;
            string host = string.IsNullOrWhiteSpace(_selectedProxyHost) ? "127.0.0.1" : _selectedProxyHost;
            int port = (int)_numPort.Value;
            string type = _rbHttp.Checked ? "http" : "socks5";
            _btnTestProxy.Enabled = false;
            _lblProxyTestResult.ForeColor = Palette.TextMuted;
            _lblProxyTestResult.Text = T($"正在测试 {type.ToUpperInvariant()}://{host}:{port} -> Google API...", $"Testing {type.ToUpperInvariant()}://{host}:{port} -> Google API...");

            try
            {
                var result = await EnvironmentDetector.TestProxyAsync(host, port, type);
                if (IsDisposed || Disposing) return;

                if (result.Ok)
                {
                    _lblProxyTestResult.ForeColor = Palette.OkText;
                    _lblProxyTestResult.Text = T(
                        $"● 连通正常（握手+隧道 {result.TotalLatencyMs} ms）",
                        $"● Connected ({result.TotalLatencyMs} ms)");
                    AppendLog($"[Proxy Test] {result.Message}");
                }
                else
                {
                    _lblProxyTestResult.ForeColor = Palette.DangerText;
                    _lblProxyTestResult.Text = T($"✕ 测试失败: {result.Message}", $"✕ Failed: {result.Message}");
                    AppendLog($"[Proxy Test] FAILED: {result.Message}");
                }
            }
            catch (Exception ex)
            {
                if (!IsDisposed && !Disposing)
                {
                    _lblProxyTestResult.ForeColor = Palette.DangerText;
                    _lblProxyTestResult.Text = T($"✕ 测试失败: {ex.Message}", $"✕ Failed: {ex.Message}");
                    AppendLog($"[Proxy Test] ERROR: {ex.Message}");
                }
            }
            finally
            {
                if (!IsDisposed && !Disposing)
                {
                    _btnTestProxy.Enabled = !_isBusy && _chkEnableProxy.Checked;
                }
            }
        }

        private bool EnsurePreconditions(bool requireAsar, bool requireStopProcess, bool requireExeOrAsar = false)
        {
            InspectCurrentPathFromUi();
            if (_currentInstall == null || !_currentInstall.Exists)
            {
                MessageBox.Show(this,
                    T("请先选择有效的 Antigravity 安装目录。", "Please select a valid Antigravity installation folder."),
                    Text, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return false;
            }
            if (requireAsar && !_currentInstall.HasAsar)
            {
                MessageBox.Show(this,
                    T($"未在所选目录找到 resources\\app.asar：\n{_currentInstall.AsarPath}", $"resources\\app.asar not found at:\n{_currentInstall.AsarPath}"),
                    Text, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return false;
            }
            if (requireExeOrAsar && !File.Exists(_currentInstall.ExePath) && !_currentInstall.HasAsar)
            {
                MessageBox.Show(this,
                    T($"所选目录未找到 Antigravity.exe 或 resources\\app.asar：\n{_currentInstall.RootDir}", $"Neither Antigravity.exe nor resources\\app.asar was found in:\n{_currentInstall.RootDir}"),
                    Text, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return false;
            }

            if (_currentInstall.NeedsElevation && !EnvironmentDetector.IsAdministrator())
            {
                var res = MessageBox.Show(this,
                    T("目标安装目录位于受保护位置（如 Program Files），需要管理员权限。\n是否以管理员身份重新启动安装器？",
                      "The target folder requires Administrator privileges.\nRelaunch installer as Administrator?"),
                    Text, MessageBoxButtons.YesNo, MessageBoxIcon.Question);
                if (res == DialogResult.Yes)
                {
                    try
                    {
                        EnvironmentDetector.RelaunchElevated(_currentInstall.RootDir);
                        Close();
                    }
                    catch (Win32Exception ex) when (ex.NativeErrorCode == 1223)
                    {
                        AppendLog(T("已取消管理员提权。", "Administrator elevation cancelled."));
                    }
                    catch (Exception ex)
                    {
                        MessageBox.Show(this, ex.Message, Text, MessageBoxButtons.OK, MessageBoxIcon.Error);
                    }
                }
                return false;
            }

            if (requireStopProcess && EnvironmentDetector.IsAntigravityRunning())
            {
                var res = MessageBox.Show(this,
                    T("检测到 Antigravity.exe 正在运行。\n是否自动关闭 Antigravity 以安全完成文件替换？",
                      "Antigravity.exe is currently running.\nClose it automatically to continue safely?"),
                    Text, MessageBoxButtons.YesNo, MessageBoxIcon.Question);
                if (res != DialogResult.Yes)
                {
                    AppendLog(T("操作已取消：请先关闭 Antigravity。", "Cancelled: please close Antigravity first."));
                    return false;
                }
                AppendLog(T("正在关闭运行中的 Antigravity.exe...", "Closing running Antigravity.exe..."));
                if (!EnvironmentDetector.StopAntigravityProcesses(5000))
                {
                    MessageBox.Show(this,
                        T("未能关闭 Antigravity.exe，请手动退出后重试。", "Could not close Antigravity.exe. Please exit it manually and retry."),
                        Text, MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return false;
                }
                AppendLog(T("   ✓ Antigravity.exe 已退出。", "   ✓ Antigravity.exe closed."));
            }

            return true;
        }

        private async Task ExecuteInstallOrUpdateAsync()
        {
            if (_isBusy) return;
            if (!EnsurePreconditions(requireAsar: true, requireStopProcess: true)) return;

            string rootDir = _currentInstall.RootDir;
            string resourcesDir = _currentInstall.ResourcesDir;
            string exePath = _currentInstall.ExePath;
            bool enableProxy = _chkEnableProxy.Checked;
            bool includeZhPack = _chkZhPack.Checked;
            string proxyHost = string.IsNullOrWhiteSpace(_selectedProxyHost) ? "127.0.0.1" : _selectedProxyHost;
            int proxyPort = (int)_numPort.Value;
            string proxyType = _rbHttp.Checked ? "http" : "socks5";
            bool closingSilently = false;

            SetBusy(true);
            try
            {
                AppendLog(T("开始安装 / 更新 Antigravity Token Stats 补丁...", "Starting patch installation..."));
                var result = await Task.Run(() =>
                {
                    var patchRes = AsarPatcher.Patch(
                        resourcesDir,
                        _contract,
                        includeZhPack: includeZhPack,
                        log: AppendLog);
                    if (enableProxy)
                    {
                        ProxyInstaller.Install(rootDir, proxyHost, proxyPort, proxyType, AppendLog);
                    }
                    return patchRes;
                });
                if (IsDisposed || Disposing) return;

                PreferencesStore.SaveInstallerPreferences(new InstallerPreferences
                {
                    ZhPack = includeZhPack,
                    EnableProxy = enableProxy,
                    ProxyHost = proxyHost,
                    ProxyPort = proxyPort,
                    ProxyType = proxyType,
                    LaunchAfter = _chkLaunchAfter.Checked,
                    LastInstallDir = rootDir
                });

                InspectCurrentPathFromUi(forceSyncCheckboxes: true);
                if (enableProxy)
                {
                    AppendLog(T($"代理日志目录: {ResolveProxyLogPath(rootDir)}", $"Proxy log directory: {ResolveProxyLogPath(rootDir)}"));
                }
                AppendLog(T(
                    "✓ 安装完成！请在 Antigravity 中点击 Settings -> Usage Stats。",
                    "✓ Installation complete! Open Settings -> Usage Stats inside Antigravity."));

                if (await CompleteWithOptionalLaunchAsync(
                    _chkLaunchAfter.Checked && File.Exists(exePath),
                    exePath,
                    rootDir,
                    T("安装成功！\n打开 Antigravity 后进入 Settings -> Usage Stats 即可查看统计看板。",
                      "Installation succeeded!\nOpen Settings -> Usage Stats in Antigravity to view the dashboard.")))
                {
                    closingSilently = true;
                    return;
                }
            }
            catch (Exception ex)
            {
                AppendLog(T($"✕ 安装失败: {ex.Message}", $"✕ Installation failed: {ex.Message}"));
                MessageBox.Show(this, ex.Message, Text, MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            finally
            {
                if (!closingSilently && !IsDisposed && !Disposing)
                {
                    SetBusy(false);
                    InspectCurrentPathFromUi();
                }
            }
        }

        private async Task ExecuteProxyOnlyAsync()
        {
            if (_isBusy) return;
            if (!EnsurePreconditions(requireAsar: false, requireStopProcess: false, requireExeOrAsar: true)) return;

            string rootDir = _currentInstall.RootDir;
            string exePath = _currentInstall.ExePath;
            string proxyHost = string.IsNullOrWhiteSpace(_selectedProxyHost) ? "127.0.0.1" : _selectedProxyHost;
            int proxyPort = (int)_numPort.Value;
            string proxyType = _rbHttp.Checked ? "http" : "socks5";
            bool closingSilently = false;

            string targetDll = Path.Combine(rootDir, "version.dll");
            bool dllMatches = false;
            if (File.Exists(targetDll))
            {
                try
                {
                    string embeddedHash = EmbeddedAssets.ComputeSha256Hex(EmbeddedAssets.ReadBytes("version.dll"));
                    dllMatches = string.Equals(EmbeddedAssets.ComputeFileSha256Hex(targetDll), embeddedHash, StringComparison.Ordinal);
                }
                catch { }
            }

            if (!dllMatches && EnvironmentDetector.IsAntigravityRunning())
            {
                if (!EnsurePreconditions(requireAsar: false, requireStopProcess: true, requireExeOrAsar: true)) return;
            }

            SetBusy(true);
            try
            {
                AppendLog(T("正在更新本地进程代理配置...", "Updating local process proxy..."));
                await Task.Run(() => ProxyInstaller.Install(rootDir, proxyHost, proxyPort, proxyType, AppendLog));
                if (IsDisposed || Disposing) return;

                var existingSaved = PreferencesStore.LoadInstallerPreferences();
                bool zhPackVal = _currentInstall != null && _currentInstall.IsPatched
                    ? _currentInstall.ZhPackInstalled
                    : (existingSaved?.ZhPack ?? _chkZhPack.Checked);
                PreferencesStore.SaveInstallerPreferences(new InstallerPreferences
                {
                    ZhPack = zhPackVal,
                    EnableProxy = true,
                    ProxyHost = proxyHost,
                    ProxyPort = proxyPort,
                    ProxyType = proxyType,
                    LaunchAfter = _chkLaunchAfter.Checked,
                    LastInstallDir = rootDir
                });

                InspectCurrentPathFromUi();
                AppendLog(T($"代理日志目录: {ResolveProxyLogPath(rootDir)}", $"Proxy log directory: {ResolveProxyLogPath(rootDir)}"));
                AppendLog(T("✓ 本地进程代理更新完成。", "✓ Local process proxy updated."));

                if (await CompleteWithOptionalLaunchAsync(
                    _chkLaunchAfter.Checked && !EnvironmentDetector.IsAntigravityRunning() && File.Exists(exePath),
                    exePath,
                    rootDir,
                    T($"本地进程代理已配置为 {proxyType}://{proxyHost}:{proxyPort}。",
                      $"Local process proxy configured as {proxyType}://{proxyHost}:{proxyPort}.")))
                {
                    closingSilently = true;
                    return;
                }
            }
            catch (Exception ex)
            {
                AppendLog(T($"✕ 代理更新失败: {ex.Message}", $"✕ Proxy update failed: {ex.Message}"));
                MessageBox.Show(this, ex.Message, Text, MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            finally
            {
                if (!closingSilently && !IsDisposed && !Disposing)
                {
                    SetBusy(false);
                    InspectCurrentPathFromUi();
                }
            }
        }

        private async Task ExecuteUninstallAsync()
        {
            if (_isBusy) return;
            if (!EnsurePreconditions(requireAsar: true, requireStopProcess: true)) return;

            var confirm = MessageBox.Show(this,
                T("确定要卸载补丁并还原 Antigravity 官方出厂状态吗？（将同时移除本地代理文件）",
                  "Are you sure you want to uninstall and restore Antigravity to factory state? (Local proxy files will also be removed)"),
                Text, MessageBoxButtons.YesNo, MessageBoxIcon.Question);
            if (confirm != DialogResult.Yes) return;

            string resourcesDir = _currentInstall.ResourcesDir;
            SetBusy(true);
            try
            {
                AppendLog(T("正在卸载并还原出厂状态...", "Uninstalling and restoring factory state..."));
                var result = await Task.Run(() => AsarPatcher.Unpatch(resourcesDir, _contract, removeProxy: true, log: AppendLog));
                if (IsDisposed || Disposing) return;
                InspectCurrentPathFromUi(forceSyncCheckboxes: true);

                if (result.Pristine)
                {
                    AppendLog(T("✓ 已卸载补丁并还原至官方初始状态。", "✓ Successfully uninstalled and factory state restored."));
                    MessageBox.Show(this,
                        T("已成功卸载并还原至官方出厂状态。", "Successfully uninstalled and restored to factory state."),
                        Text, MessageBoxButtons.OK, MessageBoxIcon.Information);
                }
                else
                {
                    AppendLog($"⚠️ {result.Message}");
                    MessageBox.Show(this,
                        T("未找到 app.asar.backup，无法从备份还原 app.asar；已清理代理与重定向文件。",
                          "app.asar.backup was not found; proxy and redirect files were cleaned."),
                        Text, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                }
            }
            catch (Exception ex)
            {
                AppendLog(T($"✕ 卸载还原失败: {ex.Message}", $"✕ Uninstall and restore failed: {ex.Message}"));
                MessageBox.Show(this, ex.Message, Text, MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            finally
            {
                SetBusy(false);
                InspectCurrentPathFromUi();
            }
        }

        private static string ResolveProxyLogPath(string rootDir)
        {
            if (!string.IsNullOrWhiteSpace(rootDir))
            {
                string appLogDir = Path.Combine(rootDir, "logs");
                if (Directory.Exists(appLogDir) && Directory.GetFiles(appLogDir, "proxy*.log*").Length > 0)
                {
                    return appLogDir;
                }
            }
            return Path.Combine(Path.GetTempPath(), "antigravity-proxy-logs");
        }

        private enum LaunchOutcome
        {
            Failed,
            TimedOut,
            Shown
        }

        private async Task<bool> CompleteWithOptionalLaunchAsync(bool shouldLaunch, string exePath, string rootDir, string successMessage)
        {
            if (IsDisposed || Disposing) return true;

            string message = successMessage;
            MessageBoxIcon icon = MessageBoxIcon.Information;

            if (shouldLaunch)
            {
                var outcome = await LaunchAntigravityAsync(exePath, rootDir, _closeCts.Token);
                if (IsDisposed || Disposing) return true;

                if (outcome == LaunchOutcome.Shown)
                {
                    Close();
                    return true;
                }

                icon = MessageBoxIcon.Warning;
                message += outcome == LaunchOutcome.TimedOut
                    ? T("\n\nAntigravity 已启动，但 10 秒内未检测到可见窗口，请检查是否已在后台运行。",
                        "\n\nAntigravity was launched, but no visible window appeared within 10s.")
                    : T("\n\n但自动启动 Antigravity 失败，请手动启动。",
                        "\n\nHowever, launching Antigravity automatically failed. Please launch it manually.");
            }

            if (IsDisposed || Disposing) return true;
            MessageBox.Show(this, message, Text, MessageBoxButtons.OK, icon);
            return false;
        }

        private async Task<LaunchOutcome> LaunchAntigravityAsync(string exePath, string workDir, CancellationToken cancelToken)
        {
            Process proc = null;
            try
            {
                AllowSetForegroundWindow(ASFW_ANY);
                proc = Process.Start(new ProcessStartInfo
                {
                    FileName = exePath,
                    WorkingDirectory = workDir,
                    WindowStyle = ProcessWindowStyle.Normal,
                    UseShellExecute = true
                });
                AppendLog(T("已启动 Antigravity.exe。", "Launched Antigravity.exe."));
                AppendLog(T("正在等待 Antigravity 窗口显示到前台...", "Waiting for Antigravity window to come to front..."));

                // Keep the installer alive briefly so Windows retains foreground activation rights
                // until Electron finishes creating its main window.
                IntPtr hWnd = await Task.Run(() => WaitForMainWindow(proc, exePath, timeoutMs: 10000, cancelToken));
                if (hWnd == IntPtr.Zero)
                {
                    return LaunchOutcome.TimedOut;
                }
                if (!IsDisposed && !Disposing && GetForegroundWindow() == Handle)
                {
                    ShowWindow(hWnd, IsIconic(hWnd) ? SW_RESTORE : SW_SHOW);
                    SetForegroundWindow(hWnd);
                }
                return LaunchOutcome.Shown;
            }
            catch (Exception ex)
            {
                if (!IsDisposed && !Disposing && !cancelToken.IsCancellationRequested)
                {
                    AppendLog(T($"启动 Antigravity 失败: {ex.Message}", $"Failed to launch Antigravity: {ex.Message}"));
                }
                return LaunchOutcome.Failed;
            }
            finally
            {
                proc?.Dispose();
            }
        }

        private static IntPtr WaitForMainWindow(Process launchedProc, string exePath, int timeoutMs, CancellationToken cancelToken)
        {
            string procName = Path.GetFileNameWithoutExtension(exePath);
            string fullTarget = "";
            try { fullTarget = Path.GetFullPath(exePath); } catch { }

            var sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < timeoutMs && !cancelToken.IsCancellationRequested)
            {
                if (launchedProc != null)
                {
                    try
                    {
                        if (!launchedProc.HasExited)
                        {
                            launchedProc.Refresh();
                            IntPtr h = launchedProc.MainWindowHandle;
                            if (h != IntPtr.Zero && IsWindowVisible(h))
                            {
                                return h;
                            }
                        }
                    }
                    catch { }
                }

                // Fallback for launcher stubs / multi-process Electron startup
                if (!string.IsNullOrEmpty(procName))
                {
                    Process[] procs = null;
                    try { procs = Process.GetProcessesByName(procName); } catch { }
                    if (procs != null)
                    {
                        try
                        {
                            foreach (var p in procs)
                            {
                                if (cancelToken.IsCancellationRequested) return IntPtr.Zero;
                                try
                                {
                                    if (p.HasExited) continue;
                                    string modPath = EnvironmentDetector.TryGetProcessPath(p.Id);
                                    if (!string.IsNullOrEmpty(fullTarget))
                                    {
                                        if (string.IsNullOrEmpty(modPath) ||
                                            !string.Equals(Path.GetFullPath(modPath), fullTarget, StringComparison.OrdinalIgnoreCase))
                                        {
                                            continue;
                                        }
                                    }
                                    IntPtr h = p.MainWindowHandle;
                                    if (h != IntPtr.Zero && IsWindowVisible(h))
                                    {
                                        return h;
                                    }
                                }
                                catch { }
                            }
                        }
                        finally
                        {
                            foreach (var p in procs)
                            {
                                p.Dispose();
                            }
                        }
                    }
                }

                if (cancelToken.IsCancellationRequested) return IntPtr.Zero;
                try
                {
                    if (cancelToken.WaitHandle.WaitOne(150)) return IntPtr.Zero;
                }
                catch (ObjectDisposedException)
                {
                    return IntPtr.Zero;
                }
            }
            return IntPtr.Zero;
        }
    }
}
