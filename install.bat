@echo off
setlocal enabledelayedexpansion
title Galactic Brain - Installation

echo.
echo ==============================================================
echo   Galactic Brain - Installation
echo ==============================================================
echo.

REM ----- 1. Check Node.js -----
echo [1/5] Verification de Node.js...
where node >nul 2>nul
if errorlevel 1 (
    echo.
    echo  [!] Node.js n'est pas installe.
    echo.
    echo  Le serveur MCP a besoin de Node.js pour Claude Desktop.
    echo  Le plugin Obsidian fonctionne sans, mais sans Claude.
    echo.
    set /p "NODECHOICE=  Ouvrir la page Node.js maintenant ? (O/N) : "
    if /i "!NODECHOICE!"=="O" start https://nodejs.org/
    echo.
    echo  Installation continuera SANS le serveur MCP.
    echo.
    set "SKIP_MCP=1"
    pause
) else (
    for /f "tokens=*" %%i in ('node --version') do set NODE_VERSION=%%i
    echo       OK : Node.js !NODE_VERSION!
)
echo.

REM ----- 2. Locate vault -----
echo [2/5] Recherche du coffre Obsidian...
set "DEFAULT_VAULT=%USERPROFILE%\Documents\Obsidian Vault"

if exist "%DEFAULT_VAULT%\.obsidian\" (
    echo       OK : %DEFAULT_VAULT%
    set "VAULT_PATH=%DEFAULT_VAULT%"
) else (
    echo       Coffre non trouve a l'emplacement par defaut.
    echo.
    set /p "VAULT_PATH=  Chemin de ton coffre Obsidian : "
    if not exist "!VAULT_PATH!\.obsidian\" (
        echo.
        echo  [X] Pas de dossier .obsidian dans "!VAULT_PATH!"
        echo  Verifie que c'est bien le dossier racine de ton coffre.
        echo.
        pause
        exit /b 1
    )
)
echo.

REM ----- 3. Install plugin -----
echo [3/5] Installation du plugin Obsidian...
set "PLUGIN_DIR=%VAULT_PATH%\.obsidian\plugins\galactic-brain"

if not exist "%VAULT_PATH%\.obsidian\plugins\" mkdir "%VAULT_PATH%\.obsidian\plugins\"
if exist "%PLUGIN_DIR%\" (
    echo       Mise a jour du plugin existant...
    rmdir /s /q "%PLUGIN_DIR%"
)
mkdir "%PLUGIN_DIR%"

xcopy /s /q /y "%~dp0plugin\*" "%PLUGIN_DIR%\" >nul
if errorlevel 1 (
    echo  [X] Echec de la copie du plugin.
    pause
    exit /b 1
)
echo       OK : %PLUGIN_DIR%
echo.

if defined SKIP_MCP goto END_OK

REM ----- 4. Install MCP server -----
echo [4/5] Installation du serveur MCP...
set "MCP_DIR=%USERPROFILE%\galactic-brain-mcp"

set "HAS_NODE_MODULES="
if exist "%MCP_DIR%\node_modules\" set "HAS_NODE_MODULES=1"
if not exist "%MCP_DIR%\" mkdir "%MCP_DIR%"

xcopy /s /q /y "%~dp0mcp\*" "%MCP_DIR%\" >nul
echo       OK : %MCP_DIR%

if defined HAS_NODE_MODULES (
    echo       node_modules deja present, skip npm install
) else (
    echo       Installation des dependances ^(1-2 min^)...
    pushd "%MCP_DIR%"
    call npm install --silent 2>nul
    popd
    echo       OK : dependances installees
)
echo.

REM ----- 5. Configure Claude Desktop -----
echo [5/5] Configuration de Claude Desktop...
set "CLAUDE_DIR=%APPDATA%\Claude"
set "CLAUDE_CONFIG=%CLAUDE_DIR%\claude_desktop_config.json"

if not exist "%CLAUDE_DIR%\" mkdir "%CLAUDE_DIR%"

set "MCP_INDEX=%MCP_DIR%\dist\index.js"
set "MCP_INDEX_JSON=%MCP_INDEX:\=\\%"
set "VAULT_PATH_JSON=%VAULT_PATH:\=\\%"

if exist "%CLAUDE_CONFIG%" (
    copy /y "%CLAUDE_CONFIG%" "%CLAUDE_CONFIG%.galactic-bak" >nul
    echo       Sauvegarde : claude_desktop_config.json.galactic-bak
    echo.
    echo  [!] Config Claude existante. Ajoute manuellement dans "mcpServers" :
    echo.
    echo      "galactic-brain": {
    echo        "command": "node",
    echo        "args": ["%MCP_INDEX_JSON%"],
    echo        "env": { "GALACTIC_VAULT_PATH": "%VAULT_PATH_JSON%" }
    echo      }
    echo.
) else (
    >"%CLAUDE_CONFIG%" (
        echo {
        echo   "mcpServers": {
        echo     "galactic-brain": {
        echo       "command": "node",
        echo       "args": ["%MCP_INDEX_JSON%"],
        echo       "env": { "GALACTIC_VAULT_PATH": "%VAULT_PATH_JSON%" }
        echo     }
        echo   }
        echo }
    )
    echo       OK : %CLAUDE_CONFIG% cree
)
echo.

:END_OK
echo ==============================================================
echo   Installation terminee !
echo ==============================================================
echo.
echo  Prochaines etapes :
echo.
echo    1. Ouvre Obsidian
echo    2. Settings ^> Modules complementaires
echo       desactive ET reactive "Galactic Brain"
echo    3. Ouvre la vue (icone constellation, sidebar gauche)
echo    4. Clique [Sync]
if not defined SKIP_MCP (
echo    5. Quitte Claude Desktop COMPLETEMENT (systray, clic droit, Quit)
echo    6. Relance Claude Desktop
echo    7. Demande : "Donne-moi un recap de mon profil GitHub"
)
echo.
echo  Pour desinstaller : double-clique uninstall.bat
echo.
pause
exit /b 0
