const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const express = require('express');
const ffmpeg = require('fluent-ffmpeg');
const ffmpegStatic = require('ffmpeg-static'); 
const ffprobeStatic = require('ffprobe-static');

app.disableHardwareAcceleration();

// --- THE ASAR UNPACK FIX ---
let ffmpegPath = ffmpegStatic;
let ffprobePath = ffprobeStatic.path;

if (ffmpegPath.includes('app.asar')) {
    ffmpegPath = ffmpegPath.replace('app.asar', 'app.asar.unpacked');
    ffprobePath = ffprobePath.replace('app.asar', 'app.asar.unpacked');
}

ffmpeg.setFfmpegPath(ffmpegPath);
ffmpeg.setFfprobePath(ffprobePath); 
// ---------------------------

let mainWindow;
let movieServer;
let ioServer;
let activeSockets = new Set(); 

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 800,
        height: 650,
        backgroundColor: '#0a0e17',
        autoHideMenuBar: true,
        icon: path.join(__dirname, 'icon.ico'), // <--- ADD THIS EXACT LINE
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false
        }
    });
    mainWindow.loadFile('dashboard.html');
}

app.whenReady().then(createWindow);

// NATIVE FILE SELECTOR
ipcMain.handle('dialog:openFile', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
        properties: ['openFile'],
        filters: [{ name: 'Movies', extensions: ['mkv', 'mp4', 'avi'] }]
    });
    if (canceled) return null;
    return filePaths[0]; 
});

// CACHE CLEANUP FEATURE
ipcMain.on('clear-cache', () => {
    const outputDir = path.join(app.getPath('userData'), 'video');
    try {
        if (fs.existsSync(outputDir)) {
            fs.readdirSync(outputDir).forEach(f => {
                const fileToDelete = path.join(outputDir, f);
                if (fs.lstatSync(fileToDelete).isFile()) fs.rmSync(fileToDelete);
            });
        }
    } catch (err) { console.log("Cache clear error", err); }
});

// SMART CONVERSION ENGINE
ipcMain.on('start-conversion', (event, data) => {
    if (!data.path) return event.reply('conversion-status', 'Error: No video file.');

    const outputDir = path.join(app.getPath('userData'), 'video');
    const outputPath = path.join(outputDir, 'stream.m3u8');

    // Clean up before starting
    try {
        if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });
        fs.readdirSync(outputDir).forEach(f => {
            const fileToDelete = path.join(outputDir, f);
            if (fs.lstatSync(fileToDelete).isFile()) fs.rmSync(fileToDelete);
        });
    } catch (err) {
        return event.reply('conversion-status', `File Error: Close any open video files.`);
    }

    // Dynamic Hardware Setup
    let inputOps = [];
    let outputOps = [
        '-y', '-b:v', '2000k', '-maxrate', '2000k', '-bufsize', '4000k',
        '-g', '300', '-vf', 'scale=-2:720', '-codec:a', 'aac', '-b:a', '128k',
        '-f', 'hls', '-hls_time', '5', '-hls_playlist_type', 'event'
    ];

    if (data.hardware === 'nvidia') {
        inputOps.push('-hwaccel', 'cuda');
        outputOps.unshift('-codec:v', 'h264_nvenc', '-preset', 'p4');
    } else if (data.hardware === 'amd') {
        outputOps.unshift('-codec:v', 'h264_amf');
    } else if (data.hardware === 'intel') {
        outputOps.unshift('-codec:v', 'h264_qsv');
    } else { 
        outputOps.unshift('-codec:v', 'libx264', '-preset', 'veryfast');
    }

    // Run Engine
    ffmpeg(data.path)
        .inputOptions(inputOps)
        .outputOptions(outputOps)
        .output(outputPath)
        .on('start', () => event.reply('conversion-status', 'Shredding video...'))
        .on('progress', (progress) => {
            if (progress.percent) event.reply('conversion-progress', Math.round(progress.percent));
        })
        .on('end', () => event.reply('conversion-complete', 'Ready to Host!'))
        .on('error', (err) => event.reply('conversion-status', `Error: ${err.message}`))
        .run();
});

// SERVER BOOT
ipcMain.on('start-server', (event) => {
    if (movieServer) return; 

    const expressApp = express();
    movieServer = require('http').createServer(expressApp);
    ioServer = require('socket.io')(movieServer);

    movieServer.on('connection', (socket) => {
        activeSockets.add(socket);
        socket.once('close', () => {
            activeSockets.delete(socket);
        });
    });

    expressApp.use(express.static(path.join(__dirname, 'public')));
    expressApp.use('/video', express.static(path.join(app.getPath('userData'), 'video')));

    ioServer.on('connection', (socket) => {
        socket.on('sync-video', (data) => socket.broadcast.emit('sync-video', data));
        socket.on('periodic-sync', (data) => socket.broadcast.emit('periodic-sync', data));
        socket.on('chat-message', (msg) => ioServer.emit('chat-message', msg));
    });

    movieServer.listen(3000, '0.0.0.0', () => {
        event.reply('server-status', 'Server Live! Hosting on Port 3000');
        shell.openExternal('http://localhost:3000');
    });
});

// SERVER SHUTDOWN (THE SLEDGEHAMMER)
ipcMain.on('stop-server', (event) => {
    try {
        if (ioServer) {
            ioServer.disconnectSockets(true); 
            ioServer.close(); 
            ioServer = null;
        }

        if (movieServer) {
            for (const socket of activeSockets) {
                if (!socket.destroyed) socket.destroy();
            }
            activeSockets.clear();
            
            try { movieServer.close(); } catch(e) {} 
            movieServer = null;
        }

        event.reply('server-status', 'Server Offline. Port 3000 is free.');
    } catch (err) {
        console.error("Shutdown Error:", err);
        movieServer = null;
        ioServer = null;
        event.reply('server-status', 'Server Offline (Force Killed).');
    }
});