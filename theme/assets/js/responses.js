/* Hearts and comments under each essay.
   The section stays hidden until the comment service answers, so if it is
   ever unreachable the essay simply shows without it. */
(function () {
  var box = document.querySelector("[data-responses]");
  if (!box || !window.fetch || !window.JSON) return;

  var api = box.getAttribute("data-api").replace(/\/+$/, "");
  var page = box.getAttribute("data-page");

  var heartButton = box.querySelector("[data-heart]");
  var heartCount = box.querySelector("[data-heart-count]");
  var list = box.querySelector("[data-comments]");
  var empty = box.querySelector("[data-comments-empty]");
  var form = box.querySelector("[data-reply]");
  var nameStep = form.querySelector("[data-step='name']");
  var bodyStep = form.querySelector("[data-step='body']");
  var nameInput = form.querySelector("[name='name']");
  var bodyInput = form.querySelector("[name='body']");
  var trap = form.querySelector("[name='website']");
  var writingAs = form.querySelector("[data-as]");
  var changeName = form.querySelector("[data-change]");
  var postButton = form.querySelector("[data-post]");
  var status = form.querySelector("[data-status]");

  function remember(key, value) {
    try {
      if (value === undefined) return localStorage.getItem(key);
      localStorage.setItem(key, value);
    } catch (e) {}
    return null;
  }

  var visitor = remember("rr-visitor");
  if (!visitor || !/^[A-Za-z0-9-]{8,64}$/.test(visitor)) {
    visitor = window.crypto && crypto.randomUUID
      ? crypto.randomUUID()
      : "v-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12);
    remember("rr-visitor", visitor);
  }

  function send(path, data) {
    return fetch(api + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data)
    }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (body) {
        if (!response.ok) throw new Error(body.error || "");
        return body;
      });
    });
  }

  /* ── The heart ── */

  var hearted = false;
  var hearts = 0;

  function showHeart() {
    heartButton.setAttribute("aria-pressed", hearted ? "true" : "false");
    heartButton.setAttribute("title", hearted ? "You loved this. Tap again to take it back." : "Tap if you loved this");
    heartCount.textContent = hearts > 0 ? String(hearts) : "";
  }

  heartButton.addEventListener("click", function () {
    if (heartButton.disabled) return;
    var before = { hearted: hearted, hearts: hearts };
    hearted = !hearted;
    hearts = Math.max(0, hearts + (hearted ? 1 : -1));
    showHeart();
    heartButton.disabled = true;
    send("/heart", { page: page, visitor: visitor, on: hearted })
      .then(function (result) {
        hearts = result.hearts;
        hearted = result.hearted;
      })
      .catch(function () {
        hearted = before.hearted;
        hearts = before.hearts;
      })
      .then(function () {
        heartButton.disabled = false;
        showHeart();
      });
  });

  /* ── Comments ── */

  function readableDate(iso) {
    try {
      return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
    } catch (e) {
      return "";
    }
  }

  function addComment(comment) {
    var item = document.createElement("li");
    item.className = "comment";
    item.id = "comment-" + comment.id;

    var head = document.createElement("p");
    head.className = "comment__head";
    var name = document.createElement("span");
    name.className = "comment__name";
    name.textContent = comment.name;
    var when = document.createElement("time");
    when.className = "comment__date";
    when.setAttribute("datetime", comment.at);
    when.textContent = readableDate(comment.at);
    head.appendChild(name);
    head.appendChild(when);

    var body = document.createElement("p");
    body.className = "comment__body";
    body.textContent = comment.body;

    item.appendChild(head);
    item.appendChild(body);
    list.appendChild(item);
    empty.hidden = true;
    return item;
  }

  function say(message, isProblem) {
    status.textContent = message;
    status.className = "reply__status" + (isProblem ? " reply__status--problem" : "");
  }

  function askForComment(name) {
    writingAs.textContent = name;
    nameStep.hidden = true;
    bodyStep.hidden = false;
  }

  function askForName() {
    nameStep.hidden = false;
    bodyStep.hidden = true;
    nameInput.focus();
  }

  var savedName = remember("rr-name");
  if (savedName) {
    nameInput.value = savedName;
    askForComment(savedName);
  }

  changeName.addEventListener("click", function () {
    say("");
    askForName();
  });

  form.addEventListener("submit", function (event) {
    event.preventDefault();

    // Step one: the name.
    if (bodyStep.hidden) {
      var name = nameInput.value.replace(/\s+/g, " ").trim();
      if (!name) {
        say("Please write your name first.", true);
        nameInput.focus();
        return;
      }
      remember("rr-name", name);
      say("");
      askForComment(name);
      bodyInput.focus();
      return;
    }

    // Step two: the comment.
    var words = bodyInput.value.trim();
    if (!words) {
      say("Please write your comment first.", true);
      bodyInput.focus();
      return;
    }
    postButton.disabled = true;
    say("Posting your comment…");
    send("/comments", { page: page, name: writingAs.textContent, body: words, website: trap.value })
      .then(function (result) {
        if (!document.getElementById("comment-" + result.comment.id)) addComment(result.comment);
        bodyInput.value = "";
        say("Thank you. Your comment is posted.");
      })
      .catch(function (error) {
        say(error.message || "That didn't go through. Please check your connection and try again.", true);
      })
      .then(function () {
        postButton.disabled = false;
      });
  });

  /* ── Load what's there ── */

  fetch(api + "/responses?page=" + encodeURIComponent(page) + "&visitor=" + encodeURIComponent(visitor))
    .then(function (response) {
      if (!response.ok) throw new Error();
      return response.json();
    })
    .then(function (data) {
      hearts = data.hearts || 0;
      hearted = !!data.hearted;
      showHeart();
      (data.comments || []).forEach(addComment);
      empty.hidden = list.children.length > 0;
      box.hidden = false;
      // Arriving from a link to a particular comment.
      if (location.hash.indexOf("#comment-") === 0) {
        var target = document.getElementById(location.hash.slice(1));
        if (target) target.scrollIntoView();
      }
    })
    .catch(function () {
      /* The service didn't answer: leave the section hidden. */
    });
})();
