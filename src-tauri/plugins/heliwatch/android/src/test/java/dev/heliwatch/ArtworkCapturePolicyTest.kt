package dev.heliwatch

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ArtworkCapturePolicyTest {
  @Test fun firstPausedFrameWaitsForReadinessAndThenStaysIdle() {
    val policy = ArtworkCapturePolicy()
    val paused = PlaybackProgress(positionMs = 3_000L)
    policy.updatePlayback(paused, ready = false, now = 0L)
    assertNull(policy.deadline())

    assertTrue(policy.updatePlayback(paused, ready = true, now = 1_000L))
    assertEquals(0L, policy.deadline())
    policy.started(1_000L)
    policy.succeeded(policy.frameIntent, 1_000L)
    assertFalse(policy.updatePlayback(paused.copy(sampledAtMs = 2_000L), ready = true, now = 2_000L))
    policy.targetChanged(2_000L)
    assertNull(policy.deadline())
  }

  @Test fun pauseSeekAndResumeRespectTheNormalInterval() {
    val policy = ArtworkCapturePolicy()
    val playing = PlaybackProgress(playing = true, positionMs = 1_000L)
    policy.updatePlayback(playing, ready = true, now = 0L)
    policy.started(1_000L)
    policy.succeeded(policy.frameIntent, 1_000L)
    assertFalse(policy.updatePlayback(playing.copy(positionMs = 2_000L), ready = true, now = 2_000L))
    assertEquals(13_000L, policy.deadline())

    val paused = playing.copy(playing = false, positionMs = 2_000L)
    assertTrue(policy.updatePlayback(paused, ready = true, now = 2_000L))
    assertEquals(13_000L, policy.deadline())
    policy.started(13_000L)
    policy.succeeded(policy.frameIntent, 13_000L)
    assertNull(policy.deadline())

    val sought = paused.copy(positionMs = 2_001L)
    assertTrue(policy.updatePlayback(sought, ready = true, now = 14_000L))
    assertEquals(25_000L, policy.deadline())
    policy.started(25_000L)
    policy.succeeded(policy.frameIntent, 25_000L)
    assertNull(policy.deadline())

    assertTrue(policy.updatePlayback(sought.copy(playing = true), ready = true, now = 26_000L))
    assertEquals(37_000L, policy.deadline())
    policy.started(37_000L)
    policy.succeeded(policy.frameIntent, 37_000L)
    assertEquals(49_000L, policy.deadline())
  }

  @Test fun captureStartedBeforeASeekDoesNotSatisfyTheNewPosition() {
    val policy = ArtworkCapturePolicy()
    val startedIntent = policy.frameIntent
    policy.started(1_000L)
    policy.updatePlayback(PlaybackProgress(positionMs = 5_000L), ready = true, now = 1_004L)
    policy.succeeded(startedIntent, 1_005L)
    assertEquals(13_000L, policy.deadline())
  }

  @Test fun reactPreviewAndPausedSeekWithSameRectWaitForFramePresentation() {
    val policy = ArtworkCapturePolicy(frameSettleMs = 150L)
    val paused = PlaybackProgress()
    policy.updatePlayback(paused, ready = true, now = 1_000L)
    policy.targetChanged(1_100L)
    assertEquals(1_250L, policy.deadline())
    policy.started(1_250L)
    policy.succeeded(policy.frameIntent, 1_250L)
    assertNull(policy.deadline())

    val sought = paused.copy(positionMs = 5_000L)
    assertTrue(policy.updatePlayback(sought, ready = true, now = 14_000L))
    assertFalse(policy.updatePlayback(sought, ready = true, now = 14_100L))
    assertEquals(14_150L, policy.deadline())
    policy.started(14_150L)
    policy.succeeded(policy.frameIntent, 14_150L)
    assertNull(policy.deadline())
  }

  @Test fun pausedFailuresStopAfterTwoRetriesAndASeekRearmsAtTheNormalRate() {
    val policy = ArtworkCapturePolicy()
    repeat(3) { attempt ->
      val now = attempt * 1_000L
      assertEquals(now, policy.deadline())
      policy.started(now)
      policy.failed(policy.frameIntent, now)
      assertFalse(policy.updatePlayback(PlaybackProgress(sampledAtMs = now), ready = true, now = now))
    }
    assertNull(policy.deadline())
    policy.updatePlayback(PlaybackProgress(positionMs = 3_000L), ready = true, now = 3_000L)
    assertEquals(14_000L, policy.deadline())
  }

  @Test fun playingFailureSkipsShortRetriesWhenAllocationFails() {
    val policy = ArtworkCapturePolicy()
    policy.updatePlayback(PlaybackProgress(playing = true), ready = true, now = 1_000L)
    policy.started(1_000L)
    policy.failed(policy.frameIntent, 1_000L, allowRetry = false)
    assertEquals(13_000L, policy.deadline())
  }

  @Test fun newlyReadyFrameRearmsAnExhaustedPausedCapture() {
    val policy = ArtworkCapturePolicy()
    val paused = PlaybackProgress()
    policy.started(1_000L)
    policy.failed(policy.frameIntent, 1_000L, allowRetry = false)
    assertNull(policy.deadline())
    policy.updatePlayback(paused, ready = false, now = 1_100L)
    assertNull(policy.deadline())
    policy.updatePlayback(paused, ready = true, now = 1_200L)
    assertEquals(13_000L, policy.deadline())
  }

  @Test fun sixtyIdenticalVisiblePausedSamplesRequireOnlyTheFirstCapture() {
    val policy = ArtworkCapturePolicy()
    val paused = PlaybackProgress(positionMs = 4_000L)
    policy.updatePlayback(paused, ready = true, now = 0L)
    policy.started(0L)
    policy.succeeded(policy.frameIntent, 0L)
    repeat(60) { second ->
      val sample = paused.copy(sampledAtMs = (second + 1) * 1_000L)
      assertFalse(policy.updatePlayback(sample, ready = true, now = sample.sampledAtMs))
      assertNull(policy.deadline())
    }
  }
}
