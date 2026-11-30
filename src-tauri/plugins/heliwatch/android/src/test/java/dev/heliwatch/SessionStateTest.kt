package dev.heliwatch

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SessionStateTest {
  @After
  fun reset() = SessionState.reset()

  @Test
  fun progressUsesPlaybackRateAndStopsAdvancingOnPause() {
    val playing = PlaybackProgress().update(1_000, true, 2_500, 5_000, 1.5)
    assertEquals(2_800, playing.positionAt(1_200))
    assertEquals(5_000, playing.positionAt(10_000))

    val paused = playing.update(1_400, false, null, null, null)
    assertEquals(3_100, paused.positionAt(4_000))
    assertEquals(5_000, paused.update(4_000, null, 9_000, null, null).positionMs)
    assertEquals(paused, paused.update(5_000, null, -1, -1, Double.NaN))
  }

  @Test
  fun missingDurationClearsTheSeekRangeWithoutStoppingLivePlayback() {
    SessionState.begin("ABC123")
    SessionState.update(100, hasMedia = true, playing = true, positionMs = 500, durationMs = 4_000)
    assertTrue(SessionState.canSeek)

    SessionState.update(200, durationMs = 0)
    assertEquals(0, SessionState.playback.durationMs)
    assertTrue(SessionState.playing)
    assertFalse(SessionState.canSeek)
  }

  @Test
  fun streamGuestCanWatchButCannotControlTransport() {
    SessionState.begin("ABC123")
    SessionState.update(100, mode = "stream", hasMedia = true, canControl = false, playing = true, durationMs = 4_000)
    assertTrue(SessionState.playing)
    assertTrue(SessionState.needsService)
    assertFalse(SessionState.canControl)
    assertFalse(SessionState.canSeek)

    SessionState.update(200, canControl = true, canSeek = false)
    assertTrue(SessionState.canControl)
    assertFalse(SessionState.canSeek)
  }

  @Test
  fun geometryCannotStartPlaybackAndExplicitNoMediaOverridesLegacyFields() {
    SessionState.begin("ABC123")
    SessionState.updatePip(1920, 1080, false)
    assertFalse(SessionState.hasMedia)
    assertFalse(SessionState.needsService)
    assertFalse(SessionState.pipEnabled)

    SessionState.update(100, width = 1920, height = 1080, playing = true, durationMs = 4_000, hasMedia = false)
    assertFalse(SessionState.hasMedia)
    assertFalse(SessionState.playing)
    assertFalse(SessionState.needsService)
  }

  @Test
  fun mutedVoiceKeepsTheServiceWithoutAdvertisingVideo() {
    SessionState.begin("ABC123")
    SessionState.update(100, voiceActive = true, micOn = false)
    assertTrue(SessionState.needsService)
    assertFalse(SessionState.micOn)
    assertFalse(SessionState.hasMedia)

    SessionState.update(200, voiceActive = false)
    assertFalse(SessionState.needsService)
  }

  @Test
  fun roomTokensAreIdempotentWithinSessionAndInvalidatedOnExit() {
    SessionState.begin("ABC123")
    SessionState.update(100, hasMedia = true, playing = true, durationMs = 4_000)
    val stale = SessionState.roomId
    SessionState.begin("ABC123")
    assertTrue(SessionState.isCurrent(stale))

    SessionState.reset()
    SessionState.update(200, hasMedia = true, playing = true)
    assertFalse(SessionState.needsService)
    assertFalse(SessionState.isCurrent(stale))

    SessionState.begin("ABC123")
    assertFalse(SessionState.isCurrent(stale))
    assertFalse(SessionState.hasMedia)
    assertEquals(0, SessionState.playback.durationMs)
  }

  @Test
  fun fullscreenFollowsVideoShapeAndClearsItWhenTheSourceModeChanges() {
    SessionState.begin("ABC123")
    assertEquals(VideoShape.UNCONSTRAINED, SessionState.videoShape())
    SessionState.update(100, mode = "site", width = 1920, height = 1080)
    assertEquals(VideoShape.LANDSCAPE, SessionState.videoShape())
    SessionState.update(200, width = 1080, height = 1920)
    assertEquals(VideoShape.PORTRAIT, SessionState.videoShape())
    SessionState.update(300, width = 1080, height = 1080)
    assertEquals(VideoShape.UNCONSTRAINED, SessionState.videoShape())
    SessionState.update(400, width = 1920, height = 1080)
    SessionState.update(500, mode = "local")
    assertEquals(VideoShape.UNCONSTRAINED, SessionState.videoShape())
  }

  @Test
  fun pipAspectRemainsInAndroidBounds() {
    SessionState.begin("ABC123")
    assertEquals(16f / 9f, SessionState.aspectRatio(), 0f)
    SessionState.updatePip(1, 1000, true)
    assertEquals(0.42f, SessionState.aspectRatio(), 0f)
    SessionState.updatePip(1000, 1, true)
    assertEquals(2.39f, SessionState.aspectRatio(), 0f)
  }
}
