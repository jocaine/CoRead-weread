# Windows 本机管理员入口。这个程序单独安装，不能打进 CoRead 发行包。
[CmdletBinding()]
param(
    [ValidateSet('Web','SSH')][string]$Mode = 'SSH',
    [switch]$VerifyOnly
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()

$webAddress = 'https://aipitabox.site/analytics/dashboard'
$background = [Drawing.Color]::FromArgb(247,249,253)
$ink = [Drawing.Color]::FromArgb(25,42,72)
$muted = [Drawing.Color]::FromArgb(79,98,127)
$brand = [Drawing.Color]::FromArgb(49,83,203)
$white = [Drawing.Color]::White
$form = [Windows.Forms.Form]::new()
$form.Text = 'CoRead · 统计看板'
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedSingle'
$form.MaximizeBox = $false
$form.BackColor = $background
$form.AutoScaleMode = 'Dpi'
$form.AutoScaleDimensions = [Drawing.SizeF]::new(96,96)
$form.Font = [Drawing.Font]::new('Microsoft YaHei UI',10)
$form.Icon = [Drawing.SystemIcons]::Information
$form.ClientSize = [Drawing.Size]::new(474,318)

function Add-CoReadLabel($text,$left,$top,$width,$height,$color,$size=10,$bold=$false) {
    $label = [Windows.Forms.Label]::new()
    $label.SetBounds($left,$top,$width,$height)
    $label.Text = $text
    $label.ForeColor = $color
    $weight = if ($bold) { 'Bold' } else { 'Regular' }
    $label.Font = [Drawing.Font]::new('Microsoft YaHei UI',$size,[Drawing.FontStyle]$weight)
    $label.TextAlign = 'MiddleLeft'
    $form.Controls.Add($label)
    return $label
}
function Add-CoReadButton($text,$left,$top,$width,$primary=$false) {
    $b = [Windows.Forms.Button]::new()
    $b.SetBounds($left,$top,$width,36)
    $b.Text = $text
    $b.FlatStyle = 'Flat'
    $b.FlatAppearance.BorderColor = [Drawing.Color]::FromArgb(211,219,232)
    $b.Cursor = 'Hand'
    if ($primary) {
        $b.ForeColor = $white
        $b.BackColor = $brand
        $b.FlatAppearance.BorderSize = 0
    } else {
        $b.BackColor = $white
        $b.ForeColor = $ink
    }
    $form.Controls.Add($b)
    return $b
}
function Open-CoReadPage([string]$Address) {
    if ($Address -cne $webAddress -and $Address -notmatch '^http://127\.0\.0\.1:\d+/analytics/dashboard$') {
        throw '看板地址不正确。'
    }
    Start-Process -FilePath $Address -WindowStyle Normal
}
function Copy-CoReadLogin([string]$Value,[string]$Title) {
    try {
        $data = [Windows.Forms.DataObject]::new()
        $data.SetText($Value,[Windows.Forms.TextDataFormat]::UnicodeText)
        foreach ($format in @('ExcludeClipboardContentFromMonitorProcessing','CanIncludeInClipboardHistory','CanUploadToCloudClipboard')) {
            $data.SetData($format,[IO.MemoryStream]::new([byte[]](0,0,0,0)))
        }
        [Windows.Forms.Clipboard]::SetDataObject($data,$true,4,125)
        $feedback.Text = "$Title 已复制，请只粘贴到上方网站的登录窗口。"
    } catch { $feedback.Text = '剪贴板暂时不可用，请重试。' }
}
function Show-CoReadWeb {
    $script:login = Import-Clixml -LiteralPath (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'CoRead\AnalyticsAdmin\web-login.xml')
    if ($login -isnot [Management.Automation.PSCredential] -or $login.Password.Length -lt 20) {
        throw '请使用原来的 Windows 账户查看登录信息。'
    }
    $null = Add-CoReadLabel '网页登录' 24 16 418 34 $ink 16 $true
    $null = Add-CoReadLabel 'https://aipitabox.site/analytics/dashboard' 25 52 424 25 $muted 9
    $null = Add-CoReadLabel '账号' 25 90 44 36 $muted
    $null = Add-CoReadLabel $login.UserName 81 90 265 36 $ink 11 $true
    $accountCopy = Add-CoReadButton '复制账号' 356 90 92
    $null = Add-CoReadLabel '密码' 25 137 44 36 $muted
    $script:secretLabel = Add-CoReadLabel '••••••••••••••••' 81 137 271 36 $ink
    $secretLabel.Font = [Drawing.Font]::new('Consolas',9)
    $copy = Add-CoReadButton '复制密码' 356 137 92
    $script:reveal = [Windows.Forms.CheckBox]::new()
    $reveal.Text = '显示密码'
    $reveal.ForeColor = $muted
    $reveal.SetBounds(82,177,142,26)
    $form.Controls.Add($reveal)
    $script:feedback = Add-CoReadLabel '首次打开时填写账号和密码。只在自己的设备上保存密码。' 25 209 424 34 $muted 9
    $open = Add-CoReadButton '打开看板' 311 258 137 $true
    $close = Add-CoReadButton '关闭' 212 258 88
    $accountCopy.add_Click({ Copy-CoReadLogin $login.UserName '账号' })
    $copy.add_Click({ Copy-CoReadLogin $login.GetNetworkCredential().Password '密码' })
    $reveal.add_CheckedChanged({
        $secretLabel.Text = if ($reveal.Checked) { $login.GetNetworkCredential().Password } else { '••••••••••••••••' }
    })
    $form.add_Deactivate({ $reveal.Checked = $false })
    $close.add_Click({ $form.Close() })
    $open.add_Click({ Open-CoReadPage $webAddress })
    $form.AcceptButton = $open
    $form.CancelButton = $close
    if ($VerifyOnly) {
        if ($reveal.Checked -or $secretLabel.Text.Contains($login.GetNetworkCredential().Password)) { throw '密码应默认隐藏。' }
        $reveal.Checked = $true
        if ($secretLabel.Text -cne $login.GetNetworkCredential().Password) { throw '本机密码读取失败。' }
        $reveal.Checked = $false
        Write-Output 'Login UI OK (local Windows user, password hidden)'
        return
    }
    [void]$form.ShowDialog()
}

function Stop-CoReadTunnel {
    if ($null -ne $script:tunnel) {
        try {
            if (!$script:tunnel.HasExited) {
                # 只停止由本窗口启动的只读连接，不按名称或端口查找其他进程。
                Stop-Process -InputObject $script:tunnel -ErrorAction SilentlyContinue
                [void]$script:tunnel.WaitForExit(800)
            }
        } catch { }
        $script:tunnel.Dispose()
        $script:tunnel = $null
    }
}
function Start-CoReadTunnel {
    $script:sshPort = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0)
    try {
        $script:sshPort.Start()
        $port = $script:sshPort.LocalEndpoint.Port
    } finally { $script:sshPort.Stop() }
    $script:localAddress = "http://127.0.0.1:$port/analytics/dashboard"
    $client = Join-Path $env:SystemRoot 'System32\OpenSSH\ssh.exe'
    # -N 只建立本机转发，不在服务器运行命令。服务器身份必须已由用户确认。
    $options = '-N -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ExitOnForwardFailure=yes ' +
        '-o ForwardAgent=no -o ConnectTimeout=12 -o ServerAliveInterval=20 -o ServerAliveCountMax=2 ' +
        "-L 127.0.0.1:$($port):/var/lib/coread-analytics/dashboard.sock ubuntu@aipitabox.site"
    $script:tunnel = Start-Process -FilePath $client -ArgumentList $options -WindowStyle Hidden -PassThru
    $script:started = [DateTime]::UtcNow
}
function Test-CoReadTunnel {
    if ($null -eq $script:tunnel -or $script:tunnel.HasExited) { return $false }
    try {
        $req = [Net.HttpWebRequest]::Create($script:localAddress)
        $req.Proxy = $null
        $req.AllowAutoRedirect = $false
        $req.KeepAlive = $false
        $req.Timeout = 1400
        $resp = $req.GetResponse()
        try {
            return $resp.StatusCode -eq 200 -and $resp.Headers['Content-Security-Policy'] -match 'script-src' -and !$script:tunnel.HasExited
        } finally { $resp.Close() }
    } catch { return $false }
}
function Show-CoReadTunnel {
    $form.Text = 'CoRead · SSH 直连'
    $form.ClientSize = [Drawing.Size]::new(474,222)
    $script:titleLabel = Add-CoReadLabel '正在连接看板' 24 16 424 38 $ink 16 $true
    $script:messageLabel = Add-CoReadLabel '正在使用这台电脑的 SSH 密钥验证身份，无需输入令牌。' 25 62 423 60 $muted 10
    $script:stateLabel = Add-CoReadLabel '仅允许这台电脑访问' 25 131 422 24 $brand 9
    $script:launch = Add-CoReadButton '打开看板' 310 165 137 $true
    $launch.Enabled = $false
    $script:stopButton = Add-CoReadButton '取消' 184 165 114
    $script:stopButton.add_Click({ $form.Close() })
    $script:launch.add_Click({ Open-CoReadPage $script:localAddress })
    $script:connected = $false
    $script:tries = 0
    $script:tick = [Windows.Forms.Timer]::new()
    $tick.Interval = 380
    $tick.add_Tick({
        $tick.Stop()
        try {
            if ($script:connected) {
                if ($script:tunnel.HasExited -or ([DateTime]::UtcNow - $script:started).TotalHours -ge 2) {
                    Stop-CoReadTunnel
                    $titleLabel.Text = '连接已结束'
                    $messageLabel.Text = '请重新双击桌面的直连快捷方式，或改用网页登录。'
                    $stateLabel.Text = '本机入口已关闭'
                    $launch.Enabled = $false
                    $stopButton.Text = '关闭'
                    if ($form.WindowState -eq 'Minimized') { $form.Close() }
                    return
                }
            } elseif (Test-CoReadTunnel) {
                $script:connected = $true
                $titleLabel.Text = '已连接 CoRead 看板'
                $messageLabel.Text = '浏览器已打开看板。保持此窗口最小化即可使用，关闭此窗口会断开直连。'
                $stateLabel.Text = '仅本机可用 · 最长连接 2 小时'
                $launch.Enabled = $true
                $stopButton.Text = '断开并关闭'
                $tick.Interval = 2500
                if ($VerifyOnly) { $form.Close(); return }
                $form.WindowState = 'Minimized'
                Open-CoReadPage $script:localAddress
            } elseif (!$script:tunnel -or $script:tunnel.HasExited -or ([DateTime]::UtcNow - $script:started).TotalSeconds -gt 19) {
                Stop-CoReadTunnel
                if ($script:tries -ge 3) { throw '连接超时' }
                $script:tries++
                $stateLabel.Text = "仅本机可用 · 正在连接（$script:tries / 3）"
                Start-CoReadTunnel
            }
            $tick.Start()
        } catch {
            $titleLabel.Text = '直连暂时不可用'
            $messageLabel.Text = '请检查网络和本机 SSH 登录设置，或从桌面选择「CoRead 看板（网页登录）」。'
            $stateLabel.Text = '尚未连接'
            $stopButton.Text = '关闭'
            if ($VerifyOnly) { $form.Close() } else { $form.WindowState = 'Normal' }
        }
    })
    $form.add_Shown({ $tick.Start() })
    $form.add_FormClosing({ $tick.Stop() })
    try {
        if ($VerifyOnly) {
            $form.Opacity = 0
            $form.ShowInTaskbar = $false
        }
        [void]$form.ShowDialog()
        if ($VerifyOnly) {
            if (!$script:connected) { throw 'SSH check failed' }
            Write-Output 'SSH launcher OK (loopback only)'
        }
    } finally {
        $tick.Dispose()
        Stop-CoReadTunnel
    }
}
try {
    if ($Mode -eq 'Web') { Show-CoReadWeb } else { Show-CoReadTunnel }
} catch {
    if ($VerifyOnly) { throw }
    [void][Windows.Forms.MessageBox]::Show('无法打开看板，请确认当前 Windows 用户和本机登录设置。','CoRead')
} finally { $form.Dispose() }
