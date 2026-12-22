package dev.heliwatch

import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Test

class SitePlaybackSampleTest {
  @After
  fun reset() = SessionState.reset()

  private fun sample(vararg changes: String): SitePlaybackSample {
    val message = JSONObject(
      """{"t":"video","found":true,"playing":true,"time":12.5,"duration":90,"rate":1.5,"width":1920,"height":1080,"src":"blob:movie"}"""
    )
    changes.forEach { extra ->
      val overrides = JSONObject("{" + extra.removePrefix(",") + "}")
      overrides.keys().forEach { key -> message.put(key, overrides.get(key)) }
    }
    return SitePlaybackSample.from(message)!!
  }

  private val paused = """"document":17,"player":[],"playing":false,"time":40"""
  private val waiting = """"document":17,"player":[],"found":false,"playing":false,"startable":true,"count":1,"time":0,"duration":0,"width":0,"height":0"""

  @Test
  fun samePausedPlayerKeepsPlayAndLastPositionUntilMetadataReturns() {
    SessionState.begin("ABC123")
    sample(paused).apply(1_000)
    for (time in listOf(2_000L, 9_000L)) {
      val pending = sample(waiting)
      pending.apply(time)
      assertEquals("blob:movie", pending.source)
      assertTrue(SessionState.hasMedia)
      assertTrue(SessionState.needsService)
      assertTrue(SessionState.canControl)
      assertFalse(SessionState.playing)
      assertFalse(SessionState.canSeek)
      assertEquals(40_000L, SessionState.playback.positionAt(time + 1_000))
      assertEquals(90_000L, SessionState.playback.durationMs)
      assertEquals(1.5f, SessionState.playback.rate, 0f)
      assertEquals(VideoShape.LANDSCAPE, SessionState.videoShape())
    }
    sample(""""document":17,"player":[],"time":41""").apply(10_000)
    assertTrue(SessionState.playing)
    assertTrue(SessionState.canSeek)
    assertEquals(41_000L, SessionState.playback.positionMs)
  }

  @Test
  fun unavailableOrReplacedPlayerCannotReuseThePreviousMediaCard() {
    SessionState.begin("ABC123")
    sample(waiting).apply(0)
    assertFalse(SessionState.hasMedia)
    for (change in listOf(
      """"src":"blob:other"""", """"document":18""", """"player":[{"url":"https://example.org","index":0}]""",
      """"startable":false""", """"count":0""", """"error":3""",
    )) {
      sample(paused).apply(1_000)
      sample(waiting, change).apply(2_000)
      assertFalse(change, SessionState.hasMedia)
      assertFalse(change, SessionState.canControl)
      assertFalse(change, SessionState.canSeek)
      sample(waiting).apply(3_000)
      assertFalse(change, SessionState.needsService)
    }
  }

  @Test
  fun navigationAndRoomRestartInvalidateTheResumeTarget() {
    SessionState.begin("ABC123")
    sample(paused).apply(1_000)
    SitePlaybackSample.clear(2_000)
    sample(waiting).apply(3_000)
    assertFalse(SessionState.hasMedia)
    sample(paused).apply(4_000)
    val stale = sample(waiting)
    SessionState.reset()
    SessionState.begin("ABC123")
    stale.apply(5_000)
    assertFalse(SessionState.hasMedia)
    sample(waiting).apply(6_000)
    assertFalse(SessionState.hasMedia)
  }

  @Test
  fun nativeSamplesUpdateTransportAndGeometryWithoutReact() {
    SessionState.begin("ABC123")
    sample().apply(1_000)
    assertTrue(SessionState.playing)
    assertTrue(SessionState.canSeek)
    assertEquals(12_500L, SessionState.playback.positionMs)
    assertEquals(90_000L, SessionState.playback.durationMs)
    assertEquals(14_000L, SessionState.playback.positionAt(2_000))
    assertEquals(VideoShape.LANDSCAPE, SessionState.videoShape())

    sample(",\"playing\":false,\"time\":40").apply(2_000)
    assertFalse(SessionState.playing)
    assertEquals(40_000L, SessionState.playback.positionAt(5_000))
  }

  @Test
  fun lostMediaAndNavigationClearPlaybackAndServiceNeed() {
    SessionState.begin("ABC123")
    sample().apply(1_000)
    sample(",\"found\":false").apply(2_000)
    assertFalse(SessionState.hasMedia)
    assertFalse(SessionState.needsService)
    assertEquals(0L, SessionState.playback.durationMs)
    assertEquals(VideoShape.UNCONSTRAINED, SessionState.videoShape())
    sample().apply(3_000)
    SitePlaybackSample.clear(4_000)
    assertFalse(SessionState.playing)
    assertFalse(SessionState.canSeek)
    assertFalse(SessionState.hasMedia)
  }

  @Test
  fun invalidFieldsCannotCreateProgressOrGeometry() {
    val parsed = sample(",\"time\":-1,\"duration\":\"Infinity\",\"width\":-5,\"height\":\"bad\",\"rate\":0")
    assertEquals(0L, parsed.positionMs)
    assertEquals(0L, parsed.durationMs)
    assertEquals(0, parsed.width)
    assertEquals(0, parsed.height)
    assertEquals(1.0, parsed.rate, 0.0)
    assertNull(SitePlaybackSample.from(JSONObject("""{"t":"selection","found":true}""")))
    assertNull(SitePlaybackSample.from(JSONObject("""{"t":"video","found":"true"}""")))
  }

  @Test
  fun samplesCannotResurrectStoppedSession() {
    SessionState.begin("ABC123")
    SessionState.reset()
    sample().apply(1_000)
    assertFalse(SessionState.roomActive)
    assertFalse(SessionState.hasMedia)
  }

  @Test
  fun viewportOnlyReturnsThePreviewForItsModeUntilCleared() {
    val viewport = ArtworkViewport<String>()
    viewport.update("site", "site rect")
    assertEquals("site rect", viewport.current("site"))
    assertNull(viewport.current("local"))
    viewport.reset()
    assertNull(viewport.current("site"))
    viewport.update("local", "file rect")
    assertEquals("file rect", viewport.current("local"))
    assertNull(viewport.current("stream"))
    viewport.update("local", null)
    assertNull(viewport.current("local"))
  }
}
