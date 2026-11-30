package dev.heliwatch

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SiteFrameDeliveryTest {
  @Test fun transitionKeepsOnlyLatestGeometryAndRejectsOldInjectionCallback() {
    val frames = SiteFrameDelivery()
    val outgoing = frames.document
    frames.desired = "windowed"
    assertTrue(frames.markReady(outgoing))
    assertEquals("windowed", frames.readyCommand)

    frames.beginDocument()
    val incoming = frames.document
    frames.desired = "fullscreen"
    frames.desired = "rotated fullscreen"
    assertFalse(frames.markReady(outgoing))
    assertNull(frames.readyCommand)
    assertTrue(frames.markReady(incoming))
    assertEquals("rotated fullscreen", frames.readyCommand)

    frames.beginDocument() // The player can navigate while the search WebView is on top.
    assertNull(frames.readyCommand)
    assertTrue(frames.markReady(frames.document))
    assertEquals("rotated fullscreen", frames.readyCommand)
    frames.desired = "fresh layout after closing search"
    assertEquals("fresh layout after closing search", frames.readyCommand)
  }

  @Test fun roomTeardownCannotResurrectFrameWhenOldCallbackArrives() {
    val frames = SiteFrameDelivery()
    val closedDocument = frames.document
    frames.desired = "old room"
    frames.reset()

    assertFalse(frames.markReady(closedDocument))
    assertTrue(frames.markReady(frames.document))
    assertNull(frames.readyCommand)
  }
}
