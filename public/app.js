const $ = (id) => document.getElementById(id);
const roomId = location.pathname.match(/^\/r\/([\w-]+)$/)?.[1];

if (roomId) startRoom();
else {
  $('home').hidden = false;
  $('create').onclick = () => {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    location.href = '/r/' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  };
}

function startRoom() {
  $('room').hidden = false;
  const localVideo = $('local').querySelector('video');
  const remoteVideo = $('remote').querySelector('video');
  // One id per page load, so the server can recognise us after a network drop.
  const clientId = Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(16).padStart(8, '0')).join('');

  let ws;
  let iceServers = [];
  let peer = null; // { pc, session, polite, makingOffer, ignoreOffer }
  let localStream = null;
  let roomFull = false;
  let retries = 0;

  const setStatus = (text) => ($('status').textContent = text);
  const setError = (text = '') => {
    $('error').textContent = text;
    $('error').hidden = !text;
  };

  // --- Signalling ---
  function connect() {
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    ws.onopen = () => ws.send(JSON.stringify({ type: 'join', room: roomId, clientId }));
    ws.onmessage = ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.type === 'joined') {
        retries = 0;
        iceServers = msg.iceServers;
        closePeer();
        setStatus('Waiting for the other person. Send them the invite link.');
      } else if (msg.type === 'full') {
        roomFull = true;
        stopSharing();
        $('share').disabled = true;
        setStatus('This room already has two people in it.');
      } else if (msg.type === 'peer-joined') {
        openPeer(msg);
      } else if (msg.type === 'peer-left') {
        closePeer();
        setStatus('The other person left.');
      } else if (msg.type === 'signal') {
        handleSignal(msg).catch(console.error);
      }
    };
    ws.onclose = () => {
      if (roomFull) return;
      // An established peer connection keeps working while signalling is down.
      if (!peer) setStatus('Connection lost. Reconnecting…');
      setTimeout(connect, Math.min(1000 * 2 ** retries++, 10_000));
    };
  }

  function signal(p, payload) {
    if (p === peer && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'signal', session: p.session, ...payload }));
    }
  }

  // --- Peer connection ("perfect negotiation": either side may offer at any time) ---
  function openPeer({ session, polite }) {
    closePeer();
    const pc = new RTCPeerConnection({ iceServers });
    const p = (peer = { pc, session, polite, makingOffer: false, ignoreOffer: false });
    setStatus('The other person is here.');

    pc.onicecandidate = ({ candidate }) => signal(p, { candidate });
    pc.onnegotiationneeded = async () => {
      try {
        p.makingOffer = true;
        await pc.setLocalDescription();
        signal(p, { description: pc.localDescription });
      } catch (err) {
        if (p === peer) console.error(err);
      } finally {
        p.makingOffer = false;
      }
    };
    pc.onconnectionstatechange = () => {
      if (p !== peer) return;
      if (pc.connectionState === 'connected') {
        setStatus('Connected.');
        setError();
      } else if (pc.connectionState === 'disconnected') {
        setStatus('Connection interrupted. Trying to recover…');
      } else if (pc.connectionState === 'failed') {
        setStatus('Not connected.');
        setError("Couldn't connect directly to the other person. A network or firewall may be blocking it. Retrying…");
        pc.restartIce();
      }
    };
    pc.ontrack = ({ streams: [stream] }) => {
      if (p !== peer) return;
      stream.onremovetrack = () => {
        if (remoteVideo.srcObject === stream && !stream.getTracks().length) showRemote(null);
      };
      if (remoteVideo.srcObject !== stream) showRemote(stream);
    };
    addLocalTracks();
  }

  async function handleSignal({ session, description, candidate }) {
    const p = peer;
    if (!p || p.session !== session) return;
    const { pc } = p;
    if (description) {
      const collision = description.type === 'offer' && (p.makingOffer || pc.signalingState !== 'stable');
      p.ignoreOffer = !p.polite && collision;
      if (p.ignoreOffer) return;
      await pc.setRemoteDescription(description);
      if (description.type === 'offer') {
        await pc.setLocalDescription();
        signal(p, { description: pc.localDescription });
      }
    } else if (candidate) {
      try {
        await pc.addIceCandidate(candidate);
      } catch (err) {
        if (!p.ignoreOffer) throw err;
      }
    }
  }

  function closePeer() {
    peer?.pc.close();
    peer = null;
    showRemote(null);
    setError();
  }

  function addLocalTracks() {
    if (!peer || !localStream) return;
    for (const track of localStream.getTracks()) peer.pc.addTrack(track, localStream);
  }

  // --- Screens ---
  async function showRemote(stream) {
    remoteVideo.srcObject = stream;
    remoteVideo.muted = false;
    $('remote').classList.toggle('live', !!stream);
    $('fullscreen').hidden = !stream;
    $('sound').hidden = true;
    if (!stream) {
      if (document.fullscreenElement === remoteVideo) document.exitFullscreen();
      return;
    }
    try {
      await remoteVideo.play();
    } catch (err) {
      // Browsers block audible autoplay until the user interacts with the page.
      if (err.name !== 'NotAllowedError' || remoteVideo.srcObject !== stream) return;
      remoteVideo.muted = true;
      $('sound').hidden = false;
      remoteVideo.play().catch(console.error);
    }
  }

  async function startSharing() {
    setError();
    if (!navigator.mediaDevices?.getDisplayMedia) {
      setError(
        isSecureContext
          ? "This browser can't share a screen. Use a desktop browser. You can still watch the other person's screen here."
          : 'Screen sharing only works over HTTPS (or on localhost). Open this site with an https:// address.',
      );
      return;
    }
    $('share').disabled = true;
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 30 } }, audio: true });
      if (roomFull) return stream.getTracks().forEach((t) => t.stop());
      localStream = stream;
      const [video] = stream.getVideoTracks();
      video.contentHint = 'detail'; // favour sharp text over smooth motion
      video.onended = stopSharing; // the browser's own "Stop sharing" button
      localVideo.srcObject = stream;
      addLocalTracks();
      updateShareUi();
    } catch (err) {
      // NotAllowedError usually just means the picker was cancelled.
      if (err.name !== 'NotAllowedError') setError(`Couldn't share your screen: ${err.message}`);
    } finally {
      $('share').disabled = roomFull;
    }
  }

  function stopSharing() {
    if (!localStream) return;
    const tracks = localStream.getTracks();
    for (const track of tracks) track.stop();
    if (peer) {
      for (const sender of peer.pc.getSenders()) {
        if (tracks.includes(sender.track)) peer.pc.removeTrack(sender);
      }
    }
    localStream = null;
    localVideo.srcObject = null;
    updateShareUi();
  }

  function updateShareUi() {
    $('local').classList.toggle('live', !!localStream);
    $('share').classList.toggle('sharing', !!localStream);
    $('share').textContent = localStream ? 'Stop sharing' : 'Share my screen';
  }

  $('share').onclick = () => (localStream ? stopSharing() : startSharing());
  $('fullscreen').onclick = () => remoteVideo.requestFullscreen();
  $('sound').onclick = () => {
    remoteVideo.muted = false;
    $('sound').hidden = true;
  };
  $('copy').onclick = async () => {
    try {
      await navigator.clipboard.writeText(location.href);
      $('copy').textContent = 'Link copied';
      setTimeout(() => ($('copy').textContent = 'Copy invite link'), 2000);
    } catch {
      prompt('Copy this link:', location.href);
    }
  };

  connect();
}
 
