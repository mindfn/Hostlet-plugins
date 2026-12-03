param([string]$Operation, [string]$TextPath, [string]$OutputPath, [string]$VoiceName)
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Speech
$speaker = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
    if ($Operation -eq "voices") {
        $voices = @($speaker.GetInstalledVoices() | Where-Object Enabled | ForEach-Object {
            @{ id = $_.VoiceInfo.Name; locale = $_.VoiceInfo.Culture.Name }
        })
        ConvertTo-Json -Compress -InputObject $voices
    } else {
        if ($VoiceName) { $speaker.SelectVoice($VoiceName) }
        $speaker.SetOutputToWaveFile($OutputPath)
        $speaker.Speak([IO.File]::ReadAllText($TextPath))
    }
} finally { $speaker.Dispose() }
